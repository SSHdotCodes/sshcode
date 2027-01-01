import { usePrivacyLabel } from "../../hooks/usePrivacyMode";
import {
  chatRowDetailsFor,
  chatRowDetailVisibility,
  toggleChatRowDetail,
} from "@t3tools/client-runtime/chat-row-details";
import { useAtomValue } from "@effect/atom-react";
import {
  getClientSettings,
  mergeEnvironmentSettings,
  persistClientSettingsUpdate,
  useClientSettings,
  useSharedSettingsSyncTargetIds,
  useUpdateEnvironmentSettings,
} from "../../hooks/useSettings";
import { chatListTabsEnabledAtom } from "../../state/server";
import { WholeNumberInput } from "./WholeNumberInput";
import { useNowMinuteMs } from "../../hooks/useNowMinute";
import { IntervalSecondsField } from "./IntervalSecondsField";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsAdvanced } from "./SettingsAdvanced";
import { useScopedSettingsWriteAllowed } from "./useScopedSettings";
import { NotificationSettings } from "./NotificationSettings";
import {
  CheckIcon,
  ChevronRightIcon,
  SearchIcon,
  SettingsIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { Link, useNavigate } from "@tanstack/react-router";
import type { CSSProperties, ReactNode } from "react";
import {
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useOptimistic,
  useRef,
  useState,
} from "react";
import {
  type BackgroundActivityProfile,
  type DesktopUpdateChannel,
  type EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  type ProviderInstanceId,
  type ScopedThreadRef,
  type SidebarProjectGroupingMode,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type EnvironmentThreadShell,
  presentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  DEFAULT_ENVIRONMENT_IDENTIFICATION_MODE,
  DEFAULT_UNIFIED_SETTINGS,
  MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
  MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
  type ChatWidth,
  type DiffLayout,
  type EnvironmentIdentificationMode,
  MAX_APPEARANCE_CONTRAST,
  MAX_CODE_FONT_SIZE,
  MAX_GLASS_OPACITY,
  MAX_INTERFACE_FONT_SIZE,
  MAX_PANEL_ANIMATION_DURATION_MS,
  MAX_PROMPT_FONT_SIZE,
  MAX_TERMINAL_FONT_SIZE,
  MIN_CODE_FONT_SIZE,
  MIN_APPEARANCE_CONTRAST,
  MIN_GLASS_OPACITY,
  MIN_INTERFACE_FONT_SIZE,
  MIN_PANEL_ANIMATION_DURATION_MS,
  MIN_PROMPT_FONT_SIZE,
  type ResponseStreamingMode,
  MIN_TERMINAL_FONT_SIZE,
  type QuitConfirmationMode,
  SidebarProjectSortOrder,
} from "@t3tools/contracts/settings";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import * as Duration from "effect/Duration";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { APP_VERSION, HOSTED_APP_CHANNEL, HOSTED_APP_CHANNEL_LABEL } from "../../branding";
import { CliCommandSettingsRow } from "./CliCommandSettingsRow";
import {
  canCheckForUpdate,
  formatWorkingChats,
  getDesktopUpdateActionError,
  getDesktopUpdateButtonTooltip,
  getDesktopUpdateCheckError,
  getDesktopUpdateInstallConfirmationMessage,
  installDesktopUpdate,
  isDesktopUpdateButtonDisabled,
  resolveDesktopUpdateButtonAction,
  shouldToastDesktopUpdateActionResult,
} from "../../components/desktopUpdate.logic";
import {
  showDesktopUpdateWaitingToast,
  useWorkflowUpdateWait,
} from "../../components/desktopUpdate.toast";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import {
  resolveEnvironmentIdentificationPillLabel,
  resolveSidebarStageBackdropVariant,
  useEnvironmentStageLabel,
} from "../SidebarStageBackdrop";
import { isElectron } from "../../env";
import { buildHostedChannelSelectionUrl, type HostedAppChannel } from "../../hostedPairing";
import { useCustomThemes } from "../../hooks/useCustomThemes";
import {
  readAppearanceModePreference,
  readThemeHalves,
  readThemePreference,
  useTheme,
} from "../../hooks/useTheme";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useOverviewEnabled } from "../../hooks/useOverview";
import {
  useRestorableSettings,
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";
import { useScopedModelDisabledReason } from "./useScopedModelAvailability";
import { useSettingsScope } from "./SettingsScopeContext";
import { UnarchiveButton } from "./UnarchiveButton";
import { ProjectDefaultsSettings } from "./ProjectDefaultsSettings";
import { HandoffBriefSettingsRows } from "./HandoffBriefSettings";
import { useThreadActions } from "../../hooks/useThreadActions";
import { useDesktopUpdateState } from "../../state/desktopUpdate";
import {
  getCustomModelOptionsByInstance,
  resolveAppModelSelectionState,
  selectsPlanAgent,
} from "../../modelSelection";
import {
  applyProviderInstanceSettings,
  deriveProviderEntriesByEnvironment,
  deriveProviderInstanceEntries,
  sortProviderInstanceEntries,
} from "../../providerInstances";
import { ensureLocalApi, readLocalApi } from "../../localApi";
import { isMacPlatform } from "../../lib/utils";
import { EMPTY_SERVER_PROVIDERS, environmentServerConfigsAtom } from "../../state/server";
import { ChatAgentLogo, ChatRowPictureOf } from "../ChatRowPieces";
import {
  filterArchivedThreadGroups,
  useArchivedThreadSnapshots,
} from "../../lib/archivedThreadsState";
import { archiveLoadNotice } from "@t3tools/client-runtime/state/threads";
import { useEnvironments } from "../../state/environments";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { DraftInput } from "../ui/draft-input";
import { Input } from "../ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { ListState } from "../ui/list-state";
import {
  DEFAULT_CODE_FONT_STACK,
  DEFAULT_SANS_FONT_STACK,
  isFontFamilyAvailable,
  isMonospaceFamily,
  resolveDefaultFamilyLabel,
  resolveTerminalFontPreference,
  resolveTerminalFontSizePreference,
  TYPOGRAPHY_ADVANCED_STORAGE_KEY,
} from "../../appearanceFonts";
import { CodeFontPreview, PromptFontPreview, TerminalFontPreview } from "./SettingsFontPreviews";
import { discoverInstalledFonts, FontFamilyPicker, useFontEnumeration } from "./FontFamilyPicker";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { Switch } from "../ui/switch";
import { Checkbox } from "../ui/checkbox";
import { ScopedSwitch } from "./ScopedSwitch";
import { UsageRingsSettingRow } from "./UsageRingsSettingRow";
import { useSidebarLayout } from "../sessionBoxes/sidebarLayout";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { HarnessThemeSettings } from "./HarnessThemeSettings";
import { ThemeLibrary } from "./ThemeSettings";
import {
  backgroundActivityOverrideSettings,
  backgroundActivitySharedPolicySettings,
  editModelOptions,
  durationToSeconds,
  getChangedSettingLabels,
  hasChangedBackgroundActivitySettings,
  PROVIDER_HEALTH_INTERVAL_STEP_SECONDS,
  isProjectGroupingEnabled,
  projectGroupingModeFromToggle,
  readLastEnabledProjectGroupingMode,
  rememberEnabledProjectGroupingMode,
  resolveBackgroundActivityProfileOption,
} from "./SettingsPanels.logic";
import {
  PolicyTooltip,
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
  SettingsSearchTarget,
  useSettingsSearchTarget,
  useSettingsSearchTargetId,
} from "./settingsLayout";
import { searchableSetting } from "./settingsSearch";
import {
  BACKGROUND_ACTIVITY_PROFILE_LABELS,
  RESPONSE_STREAMING_MODE_LABELS,
} from "./settingValueLabels";
import { ProjectFavicon } from "../ProjectFavicon";
import { PanelAnimationsPreview } from "./PanelAnimationsPreview";

const ENVIRONMENT_IDENTIFICATION_LABELS: Record<EnvironmentIdentificationMode, string> = {
  artwork: "Artwork",
  pill: "Version pill",
  none: "None",
};

const RESPONSE_STREAMING_MODE_DESCRIPTIONS: Record<ResponseStreamingMode, string> = {
  turn: "Text appears once the agent finishes its turn.",
  paragraph: "Each paragraph or code block appears as soon as it is complete.",
};

const SIDEBAR_PROJECT_SORT_ORDER_LABELS: Record<SidebarProjectSortOrder, string> = {
  updated_at: "Last user message",
  created_at: "Created at",
  manual: "Manual",
};
const isSidebarProjectSortOrder = Schema.is(SidebarProjectSortOrder);

const TIMESTAMP_FORMAT_LABELS = {
  locale: "System default",
  "12-hour": "12-hour",
  "24-hour": "24-hour",
} as const;

const CHAT_WIDTH_LABELS: Record<ChatWidth, string> = {
  comfortable: "Comfortable",
  wide: "Wide",
  full: "Full",
};

const DIFF_LAYOUT_LABELS: Record<DiffLayout, string> = {
  stacked: "Stacked",
  split: "Split",
};

const QUIT_CONFIRMATION_MODE_LABELS: Record<QuitConfirmationMode, string> = {
  direct: "Direct",
  hold: "Hold",
  "double-click": "Double press",
};

type BackgroundActivityProfileOption = BackgroundActivityProfile | "advanced";

const BACKGROUND_ACTIVITY_PROFILE_OPTION_LABELS: Record<BackgroundActivityProfileOption, string> = {
  ...BACKGROUND_ACTIVITY_PROFILE_LABELS,
  advanced: "Advanced",
};

const BACKGROUND_ACTIVITY_PROFILE_DESCRIPTIONS: Record<BackgroundActivityProfile, string> = {
  balanced:
    "Pauses background checks while no app is in use, the computer is locked, or it saves power.",
  performance: "Keeps background checks running while any app is connected.",
  "battery-saver": "Also pauses background checks while the computer or your device is on battery.",
};

const ADVANCED_BACKGROUND_ACTIVITY_DESCRIPTION = "Uses custom intervals.";

const DEFAULT_DRIVER_KIND = ProviderDriverKind.make("codex");
const BACKGROUND_ACTIVITY_BOOLEAN_OVERRIDES: ReadonlyArray<{
  readonly key:
    | "pauseWhenHostLocked"
    | "pauseWhenHostLowPower"
    | "pauseWhenClientLowPower"
    | "pauseWhenOnBattery";
  readonly label: string;
}> = [
  { key: "pauseWhenHostLocked", label: "Pause when the computer is locked" },
  { key: "pauseWhenHostLowPower", label: "Pause when the computer saves power" },
  { key: "pauseWhenClientLowPower", label: "Pause when your device saves power" },
  { key: "pauseWhenOnBattery", label: "Pause on battery" },
];

function resetBackgroundActivitySettings() {
  return {
    backgroundActivity: DEFAULT_UNIFIED_SETTINGS.backgroundActivity,
  };
}

function backgroundActivityProfileSettings(profile: BackgroundActivityProfile) {
  return {
    backgroundActivity: {
      schemaVersion: 1 as const,
      profile,
      overrides: {},
    },
  };
}

function AboutVersionTitle() {
  return (
    <span className="inline-flex items-baseline gap-2">
      <span>Version</span>
      <code className="text-2xs font-medium text-muted-foreground">{APP_VERSION}</code>
    </span>
  );
}

function AboutVersionSection() {
  const updateState = useDesktopUpdateState();
  const [isChangingUpdateChannel, setIsChangingUpdateChannel] = useState(false);
  const [isUpdateActionPending, setIsUpdateActionPending] = useState(false);

  const hasDesktopBridge = typeof window !== "undefined" && Boolean(window.desktopBridge);
  const selectedUpdateChannel = updateState?.channel ?? "latest";
  const selectedHostedAppChannel = hasDesktopBridge ? null : HOSTED_APP_CHANNEL;

  const handleUpdateChannelChange = useCallback(
    (channel: DesktopUpdateChannel) => {
      const bridge = window.desktopBridge;
      if (
        !bridge ||
        typeof bridge.setUpdateChannel !== "function" ||
        channel === selectedUpdateChannel
      ) {
        return;
      }

      setIsChangingUpdateChannel(true);
      void bridge
        .setUpdateChannel(channel)
        .catch((error: unknown) => {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Could not change update track",
              description: error instanceof Error ? error.message : "Update track change failed.",
            }),
          );
        })
        .finally(() => {
          setIsChangingUpdateChannel(false);
        });
    },
    [selectedUpdateChannel],
  );

  const handleButtonClick = useCallback(async () => {
    const bridge = window.desktopBridge;
    if (!bridge || isUpdateActionPending) return;

    const action = updateState ? resolveDesktopUpdateButtonAction(updateState) : "none";

    if (action === "download") {
      setIsUpdateActionPending(true);
      void bridge
        .downloadUpdate()
        .then((result) => {
          const actionError = shouldToastDesktopUpdateActionResult(result)
            ? getDesktopUpdateActionError(result)
            : null;
          if (actionError) {
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: "Could not download update",
                description: actionError,
              }),
            );
          }
        })
        .catch((error: unknown) => {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Could not download update",
              description: error instanceof Error ? error.message : "Download failed.",
            }),
          );
        })
        .finally(() => setIsUpdateActionPending(false));
      return;
    }

    if (action === "install") {
      setIsUpdateActionPending(true);
      let confirmed = false;
      try {
        confirmed = await ensureLocalApi().dialogs.confirm(
          getDesktopUpdateInstallConfirmationMessage(
            updateState ?? { availableVersion: null, downloadedVersion: null },
            { waitsForIdle: bridge.installUpdateWhenIdle !== undefined },
          ),
        );
      } catch (error) {
        setIsUpdateActionPending(false);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not confirm update",
            description: error instanceof Error ? error.message : "Update confirmation failed.",
          }),
        );
        return;
      }
      if (!confirmed) {
        setIsUpdateActionPending(false);
        return;
      }
      void installDesktopUpdate(bridge, updateState)
        .then((result) => {
          const actionError = shouldToastDesktopUpdateActionResult(result)
            ? getDesktopUpdateActionError(result)
            : null;
          if (!actionError && result.accepted) showDesktopUpdateWaitingToast(bridge, result.state);
          if (actionError) {
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: "Could not install update",
                description: actionError,
              }),
            );
          }
        })
        .catch((error: unknown) => {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Could not install update",
              description: error instanceof Error ? error.message : "Install failed.",
            }),
          );
        })
        .finally(() => setIsUpdateActionPending(false));
      return;
    }

    if (typeof bridge.checkForUpdate !== "function") return;
    setIsUpdateActionPending(true);
    void bridge
      .checkForUpdate()
      .then((result) => {
        const checkError = getDesktopUpdateCheckError(result);
        if (checkError) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Could not check for updates",
              description: checkError,
            }),
          );
        }
      })
      .catch((error: unknown) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not check for updates",
            description: error instanceof Error ? error.message : "Update check failed.",
          }),
        );
      })
      .finally(() => setIsUpdateActionPending(false));
  }, [isUpdateActionPending, updateState]);

  const action = updateState ? resolveDesktopUpdateButtonAction(updateState) : "none";
  const workflowWait = useWorkflowUpdateWait(updateState?.installWhenIdle);
  const buttonTooltip = updateState
    ? getDesktopUpdateButtonTooltip(updateState, workflowWait)
    : null;
  const buttonDisabled =
    action === "none"
      ? !canCheckForUpdate(updateState)
      : isDesktopUpdateButtonDisabled(updateState);

  const waiting = updateState?.installWhenIdle;
  const actionLabel: Record<string, string> = {
    download: "Download",
    install: waiting ? "Restart Now" : "Install",
  };
  const statusLabel: Record<string, string> = {
    checking: "Checking…",
    downloading: "Downloading…",
    "up-to-date": "Up to Date",
  };
  const buttonLabel =
    actionLabel[action] ?? statusLabel[updateState?.status ?? ""] ?? "Check for Updates";
  const description = waiting
    ? (workflowWait ?? `Installs when chats finish (${formatWorkingChats(waiting)}).`)
    : action === "install"
      ? updateState?.downloadedVersion
        ? `Update ${updateState.downloadedVersion} downloaded and ready to install.`
        : "Update downloaded and ready to install."
      : action === "download"
        ? updateState?.availableVersion
          ? `Update ${updateState.availableVersion} available.`
          : "Update available."
        : "Current version of the application.";

  return (
    <>
      <SettingsRow
        id={searchableSetting("app-version").id}
        title={<AboutVersionTitle />}
        description={description}
        control={
          <div className="flex items-center gap-2">
            {waiting && window.desktopBridge?.cancelUpdateWhenIdle ? (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => void window.desktopBridge?.cancelUpdateWhenIdle?.()}
              >
                Cancel
              </Button>
            ) : null}
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={buttonDisabled || isUpdateActionPending}
                    onClick={handleButtonClick}
                  >
                    {buttonLabel}
                  </Button>
                }
              />
              {buttonTooltip ? <TooltipPopup>{buttonTooltip}</TooltipPopup> : null}
            </Tooltip>
          </div>
        }
      />
      {hasDesktopBridge ? (
        <SettingsRow
          {...searchableSetting("update-track")}
          description="Use stable releases or nightly builds. Switch back anytime."
          control={
            <Select
              value={selectedUpdateChannel}
              onValueChange={(value) => {
                handleUpdateChannelChange(value as DesktopUpdateChannel);
              }}
            >
              <SelectTrigger
                size="sm"
                className="w-full sm:w-40"
                aria-label="Update track"
                disabled={isChangingUpdateChannel}
              >
                <SelectValue>
                  {selectedUpdateChannel === "nightly" ? "Nightly" : "Stable"}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem hideIndicator value="latest">
                  Stable
                </SelectItem>
                <SelectItem hideIndicator value="nightly">
                  Nightly
                </SelectItem>
              </SelectPopup>
            </Select>
          }
        />
      ) : selectedHostedAppChannel ? (
        <SettingsRow
          {...searchableSetting("update-track")}
          description="Switches the hosted app release channel."
          control={
            <Select
              value={selectedHostedAppChannel}
              onValueChange={(value) => {
                if (value === selectedHostedAppChannel) return;
                window.location.assign(
                  buildHostedChannelSelectionUrl({ channel: value as HostedAppChannel }),
                );
              }}
            >
              <SelectTrigger size="sm" className="w-full sm:w-40" aria-label="Update track">
                <SelectValue>{HOSTED_APP_CHANNEL_LABEL}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem hideIndicator value="latest">
                  Latest
                </SelectItem>
                <SelectItem hideIndicator value="nightly">
                  Nightly
                </SelectItem>
              </SelectPopup>
            </Select>
          }
        />
      ) : null}
      {hasDesktopBridge ? <CliCommandSettingsRow /> : null}
    </>
  );
}

export function useSettingsRestore(onRestored?: () => void) {
  const {
    theme,
    appearanceMode,
    setTheme,
    followSystem,
    setFollowSystem,
    setThemeHalf,
    clearThemeHalves,
    themeHalves,
  } = useTheme();
  const targetSettings = useRestorableSettings();
  const updateSettings = useUpdateScopedSettings();

  const chatListTabsEnabled = useAtomValue(chatListTabsEnabledAtom);
  const updateSharedSettings = useUpdateEnvironmentSettings(null);

  const changedSettingLabels = useMemo(
    () => [
      ...(theme !== "system" ? ["Theme"] : []),
      ...(!followSystem ? ["Follow system"] : []),
      ...(themeHalves !== null ? ["Theme mix"] : []),
      ...(chatListTabsEnabled === false ? ["Chat list tabs"] : []),
      // Every selected computer is reset, so a setting changed on any of them is named.
      ...new Set(targetSettings.flatMap(getChangedSettingLabels)),
    ],
    [chatListTabsEnabled, followSystem, targetSettings, theme, themeHalves],
  );

  const restoreDefaults = useCallback(async () => {
    if (changedSettingLabels.length === 0) return;
    const api = readLocalApi();
    const confirmed = await (api ?? ensureLocalApi()).dialogs.confirm(
      ["Restore default settings?", `This will reset: ${changedSettingLabels.join(", ")}.`].join(
        "\n",
      ),
      { variant: "destructive" },
    );
    if (!confirmed) return;

    // Only touch the theme keys that are actually dirty, so a theme-storage
    // failure cannot block restoring unrelated settings. Preferences are
    // re-read after the confirmation dialog: they may have changed (another
    // tab, an OS flip) while it was open, and rollback must restore the live
    // values rather than the ones captured at render time.
    let previousTheme = theme;
    try {
      previousTheme = readThemePreference();
    } catch {
      // Storage is unreadable; the render-time value is the best rollback.
    }
    // Picking a theme also clears the mix. Leave the pair alone if either
    // changed in another window while the question was open.
    const liveHalves = readThemeHalves();
    const sameTheme = previousTheme === theme && Equal.equals(liveHalves, themeHalves);
    const needsThemeReset = sameTheme && previousTheme !== "system";
    const needsMixReset = sameTheme && liveHalves !== null;
    const needsFollowSystemReset =
      !followSystem && readAppearanceModePreference(previousTheme) === appearanceMode;
    const notifyThemeRestoreFailure = () => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Couldn’t restore theme settings",
          description: "Try again.",
        }),
      );
    };
    // Rollback restores the base preference first (which clears any mix) and
    // then re-applies the captured mix on top, so no failure path can leave
    // the pair of keys half-restored.
    const previousHalves = liveHalves;
    const rollbackThemeState = () => {
      if (needsThemeReset) setTheme(previousTheme);
      if (previousHalves?.light) setThemeHalf("light", previousHalves.light);
      if (previousHalves?.dark) setThemeHalf("dark", previousHalves.dark);
    };
    if (needsThemeReset && !setTheme("system")) {
      notifyThemeRestoreFailure();
      return;
    }
    if (needsMixReset && !clearThemeHalves()) {
      rollbackThemeState();
      notifyThemeRestoreFailure();
      return;
    }
    if (needsFollowSystemReset && !setFollowSystem(true)) {
      rollbackThemeState();
      notifyThemeRestoreFailure();
      return;
    }
    const defaults = {
      appearanceContrast: DEFAULT_UNIFIED_SETTINGS.appearanceContrast,
      diffColorScheme: DEFAULT_UNIFIED_SETTINGS.diffColorScheme,
      chatWidth: DEFAULT_UNIFIED_SETTINGS.chatWidth,
      chatRowLook: DEFAULT_UNIFIED_SETTINGS.chatRowLook,
      redesignEnabled: DEFAULT_UNIFIED_SETTINGS.redesignEnabled,
      casualVoice: DEFAULT_UNIFIED_SETTINGS.casualVoice,
      newChatDashboardEnabled: DEFAULT_UNIFIED_SETTINGS.newChatDashboardEnabled,
      chatBackdropEnabled: DEFAULT_UNIFIED_SETTINGS.chatBackdropEnabled,
      sidebarPeekEnabled: DEFAULT_UNIFIED_SETTINGS.sidebarPeekEnabled,
      websiteIconsEnabled: DEFAULT_UNIFIED_SETTINGS.websiteIconsEnabled,
      timestampFormat: DEFAULT_UNIFIED_SETTINGS.timestampFormat,
      notificationMode: DEFAULT_UNIFIED_SETTINGS.notificationMode,
      notificationSoundEvents: DEFAULT_UNIFIED_SETTINGS.notificationSoundEvents,
      inAppNotificationsEnabled: DEFAULT_UNIFIED_SETTINGS.inAppNotificationsEnabled,
      menuBarStatusEnabled: DEFAULT_UNIFIED_SETTINGS.menuBarStatusEnabled,
      keepAwakeWhileWorking: DEFAULT_UNIFIED_SETTINGS.keepAwakeWhileWorking,
      wordWrap: DEFAULT_UNIFIED_SETTINGS.wordWrap,
      persistComposerContextStrip: DEFAULT_UNIFIED_SETTINGS.persistComposerContextStrip,
      sharedPanelWidth: DEFAULT_UNIFIED_SETTINGS.sharedPanelWidth,
      diffFilesCollapsed: DEFAULT_UNIFIED_SETTINGS.diffFilesCollapsed,
      diffIgnoreWhitespace: DEFAULT_UNIFIED_SETTINGS.diffIgnoreWhitespace,
      diffLayout: DEFAULT_UNIFIED_SETTINGS.diffLayout,
      proactivePanelsEnabled: DEFAULT_UNIFIED_SETTINGS.proactivePanelsEnabled,
      showSkillsInSlashMenu: DEFAULT_UNIFIED_SETTINGS.showSkillsInSlashMenu,
      composerCollapseOnScroll: DEFAULT_UNIFIED_SETTINGS.composerCollapseOnScroll,
      composerAutocorrectEnabled: DEFAULT_UNIFIED_SETTINGS.composerAutocorrectEnabled,
      composerRichTextEnabled: DEFAULT_UNIFIED_SETTINGS.composerRichTextEnabled,
      sendShortcut: DEFAULT_UNIFIED_SETTINGS.sendShortcut,
      followUpBehavior: DEFAULT_UNIFIED_SETTINGS.followUpBehavior,
      planModeEnabled: DEFAULT_UNIFIED_SETTINGS.planModeEnabled,
      contextWindowMeterEnabled: DEFAULT_UNIFIED_SETTINGS.contextWindowMeterEnabled,
      environmentIdentificationMode: DEFAULT_UNIFIED_SETTINGS.environmentIdentificationMode,
      glassOpacity: DEFAULT_UNIFIED_SETTINGS.glassOpacity,
      panelAnimationDurationMs: DEFAULT_UNIFIED_SETTINGS.panelAnimationDurationMs,
      sidebarThreadPreviewCount: DEFAULT_UNIFIED_SETTINGS.sidebarThreadPreviewCount,
      sidebarProjectGroupingMode: DEFAULT_UNIFIED_SETTINGS.sidebarProjectGroupingMode,
      sidebarProjectSortOrder: DEFAULT_UNIFIED_SETTINGS.sidebarProjectSortOrder,
      sidebarThreadSortOrder: DEFAULT_UNIFIED_SETTINGS.sidebarThreadSortOrder,
      legacySidebarEnabled: DEFAULT_UNIFIED_SETTINGS.legacySidebarEnabled,
      sidebarWorkingShelfEnabled: DEFAULT_UNIFIED_SETTINGS.sidebarWorkingShelfEnabled,
      hiddenChatRowDetails: DEFAULT_UNIFIED_SETTINGS.hiddenChatRowDetails,
      sidebarAutoSettleAfterDays: DEFAULT_UNIFIED_SETTINGS.sidebarAutoSettleAfterDays,
      sidebarAutoSettleKeepPullRequests: DEFAULT_UNIFIED_SETTINGS.sidebarAutoSettleKeepPullRequests,
      sidebarAutoSettleOnMerge: DEFAULT_UNIFIED_SETTINGS.sidebarAutoSettleOnMerge,
      autoResumeLimitedThreads: DEFAULT_UNIFIED_SETTINGS.autoResumeLimitedThreads,
      snoozeLimitedThreads: DEFAULT_UNIFIED_SETTINGS.snoozeLimitedThreads,
      responseStreamingMode: DEFAULT_UNIFIED_SETTINGS.responseStreamingMode,
      backgroundCompactionEnabled: DEFAULT_UNIFIED_SETTINGS.backgroundCompactionEnabled,
      keepIdleClaudeChatsWarm: DEFAULT_UNIFIED_SETTINGS.keepIdleClaudeChatsWarm,
      keepAwakeWhileAgentsWork: DEFAULT_UNIFIED_SETTINGS.keepAwakeWhileAgentsWork,
      balanceAccounts: DEFAULT_UNIFIED_SETTINGS.balanceAccounts,
      enableProviderUpdateChecks: DEFAULT_UNIFIED_SETTINGS.enableProviderUpdateChecks,
      providerIncidentsEnabled: DEFAULT_UNIFIED_SETTINGS.providerIncidentsEnabled,
      continueThreadsAfterServerUpdate: DEFAULT_UNIFIED_SETTINGS.continueThreadsAfterServerUpdate,
      backgroundActivity: DEFAULT_UNIFIED_SETTINGS.backgroundActivity,
      backgroundActivityProfile: DEFAULT_UNIFIED_SETTINGS.backgroundActivityProfile,
      automaticGitFetchInterval: DEFAULT_UNIFIED_SETTINGS.automaticGitFetchInterval,
      providerHealthRefreshInterval: DEFAULT_UNIFIED_SETTINGS.providerHealthRefreshInterval,
      defaultThreadEnvMode: DEFAULT_UNIFIED_SETTINGS.defaultThreadEnvMode,
      newWorktreesStartFromOrigin: DEFAULT_UNIFIED_SETTINGS.newWorktreesStartFromOrigin,
      addProjectBaseDirectory: DEFAULT_UNIFIED_SETTINGS.addProjectBaseDirectory,
      confirmThreadArchive: DEFAULT_UNIFIED_SETTINGS.confirmThreadArchive,
      confirmThreadDelete: DEFAULT_UNIFIED_SETTINGS.confirmThreadDelete,
      confirmThreadUnpin: DEFAULT_UNIFIED_SETTINGS.confirmThreadUnpin,
      confirmQuit: DEFAULT_UNIFIED_SETTINGS.confirmQuit,
      textGenerationModelSelection: DEFAULT_UNIFIED_SETTINGS.textGenerationModelSelection,
      fontFamilySans: DEFAULT_UNIFIED_SETTINGS.fontFamilySans,
      fontFamilyComposer: DEFAULT_UNIFIED_SETTINGS.fontFamilyComposer,
      fontFamilyCode: DEFAULT_UNIFIED_SETTINGS.fontFamilyCode,
      fontFamilyTerminal: DEFAULT_UNIFIED_SETTINGS.fontFamilyTerminal,
      fontSizeInterface: DEFAULT_UNIFIED_SETTINGS.fontSizeInterface,
      fontSizePrompt: DEFAULT_UNIFIED_SETTINGS.fontSizePrompt,
      fontSizeCode: DEFAULT_UNIFIED_SETTINGS.fontSizeCode,
      fontSizeTerminal: DEFAULT_UNIFIED_SETTINGS.fontSizeTerminal,
      fontSmoothing: DEFAULT_UNIFIED_SETTINGS.fontSmoothing,
      browserDefaultViewport: DEFAULT_UNIFIED_SETTINGS.browserDefaultViewport,
      browserDefaultZoomFactor: DEFAULT_UNIFIED_SETTINGS.browserDefaultZoomFactor,
      browserDefaultAppearance: DEFAULT_UNIFIED_SETTINGS.browserDefaultAppearance,
      browserRecordingFrameRate: DEFAULT_UNIFIED_SETTINGS.browserRecordingFrameRate,
      browserRecordingShowKeyPresses: DEFAULT_UNIFIED_SETTINGS.browserRecordingShowKeyPresses,
      browserRecordingShowMousePresses: DEFAULT_UNIFIED_SETTINGS.browserRecordingShowMousePresses,
      browserLinkTarget: DEFAULT_UNIFIED_SETTINGS.browserLinkTarget,
      browserAutoShowFloatingPreview: DEFAULT_UNIFIED_SETTINGS.browserAutoShowFloatingPreview,
      pullRequestLinksOpenInApp: DEFAULT_UNIFIED_SETTINGS.pullRequestLinksOpenInApp,
      // Re-granted like any other default. The confirmation dialog lists it by
      // name, so a user restoring defaults is told the agent regains access
      // rather than discovering it later.
      enableAgentBrowserAccess: DEFAULT_UNIFIED_SETTINGS.enableAgentBrowserAccess,
    };
    // Only send the choices that were changed when the question opened. Sending
    // every default also undoes unrelated edits and contacts computers for local changes.
    const changed = Struct.keys(defaults).filter((key) =>
      targetSettings.some((settings) =>
        key === "backgroundActivity"
          ? hasChangedBackgroundActivitySettings(settings)
          : !Equal.equals(settings[key], defaults[key]),
      ),
    );
    updateSettings(Struct.pick(defaults, changed));
    if (chatListTabsEnabled === false) updateSharedSettings({ chatListTabsEnabled: true });
    onRestored?.();
  }, [
    appearanceMode,
    changedSettingLabels,
    chatListTabsEnabled,
    updateSharedSettings,
    clearThemeHalves,
    followSystem,
    onRestored,
    setFollowSystem,
    setTheme,
    setThemeHalf,
    theme,
    themeHalves,
    targetSettings,
    updateSettings,
  ]);

  return {
    changedSettingLabels,
    restoreDefaults,
  };
}

function BackgroundActivityAdvancedDialog({
  open,
  onOpenChange,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const canWriteSettings = useScopedSettingsWriteAllowed();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const resolvedBackgroundActivity = resolveServerBackgroundActivitySettings(settings);
  const activeProfile = resolvedBackgroundActivity.profile;
  const automaticGitFetchIntervalSeconds = durationToSeconds(
    resolvedBackgroundActivity.automaticGitFetchInterval,
  );
  const providerHealthRefreshIntervalSeconds = durationToSeconds(
    resolvedBackgroundActivity.providerHealthRefreshInterval,
  );
  const hostPowerMonitorActiveIntervalSeconds = durationToSeconds(
    resolvedBackgroundActivity.hostPowerMonitorActiveInterval,
  );
  const hostPowerMonitorIdleIntervalSeconds = durationToSeconds(
    resolvedBackgroundActivity.hostPowerMonitorIdleInterval,
  );

  return (
    <Dialog open={open && canWriteSettings} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>Background Activity</DialogTitle>
          <DialogDescription>
            When SSHCode may work in the background, and how often it checks things.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <fieldset
            disabled={!canWriteSettings}
            className="min-w-0 overflow-hidden rounded-xl border bg-card text-card-foreground"
          >
            <div className="flex flex-col gap-3 border-b px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0 space-y-1">
                <div className="text-sm font-medium">When to run</div>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  Decides whether a check that is due may run now.
                </p>
              </div>
              <Select
                value={activeProfile}
                onValueChange={(value) => {
                  if (
                    value === "balanced" ||
                    value === "performance" ||
                    value === "battery-saver"
                  ) {
                    updateSettings({
                      backgroundActivity: {
                        ...backgroundActivitySharedPolicySettings(settings, value),
                        edit: "baseProfile",
                      },
                    });
                  }
                }}
              >
                <SelectTrigger
                  size="sm"
                  className="w-full sm:w-40"
                  aria-label="When background checks run"
                >
                  <SelectValue>{BACKGROUND_ACTIVITY_PROFILE_LABELS[activeProfile]}</SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  <SelectItem hideIndicator value="balanced">
                    {BACKGROUND_ACTIVITY_PROFILE_LABELS.balanced}
                  </SelectItem>
                  <SelectItem hideIndicator value="performance">
                    {BACKGROUND_ACTIVITY_PROFILE_LABELS.performance}
                  </SelectItem>
                  <SelectItem hideIndicator value="battery-saver">
                    {BACKGROUND_ACTIVITY_PROFILE_LABELS["battery-saver"]}
                  </SelectItem>
                </SelectPopup>
              </Select>
            </div>

            <div className="flex flex-col gap-3 border-b px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0 space-y-1">
                <div className="text-sm font-medium">
                  {searchableSetting("git-fetch-interval").title}
                </div>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  How often to check remote branches. 0 turns it off.
                </p>
              </div>
              <IntervalSecondsField
                label="Git fetch interval"
                value={automaticGitFetchIntervalSeconds}
                step={5}
                onCommit={(seconds) =>
                  updateSettings(
                    backgroundActivityOverrideSettings(settings, {
                      automaticGitFetchInterval: Duration.seconds(seconds),
                    }),
                  )
                }
              />
            </div>

            <div className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0 space-y-1">
                <div className="text-sm font-medium">Provider health interval</div>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  How often to check that providers work, their version and sign-in. 0 turns it off.
                  Model lists follow Check provider versions.
                </p>
              </div>
              <IntervalSecondsField
                label="Provider health interval"
                value={providerHealthRefreshIntervalSeconds}
                step={PROVIDER_HEALTH_INTERVAL_STEP_SECONDS}
                onCommit={(seconds) =>
                  updateSettings(
                    backgroundActivityOverrideSettings(settings, {
                      providerHealthRefreshInterval: Duration.seconds(seconds),
                    }),
                  )
                }
              />
            </div>

            <div className="flex flex-col gap-3 border-t px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0 space-y-1">
                <div className="text-sm font-medium">Power check while in use</div>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  How often to check the computer's power state while an app is in use.
                </p>
              </div>
              <IntervalSecondsField
                label="Power check interval while in use"
                value={hostPowerMonitorActiveIntervalSeconds}
                min={5}
                step={5}
                onCommit={(seconds) =>
                  updateSettings(
                    backgroundActivityOverrideSettings(settings, {
                      hostPowerMonitorActiveInterval: Duration.seconds(seconds),
                    }),
                  )
                }
              />
            </div>

            <div className="flex flex-col gap-3 border-t px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0 space-y-1">
                <div className="text-sm font-medium">Power check while idle</div>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  How often to check the computer's power state while no app is in use.
                </p>
              </div>
              <IntervalSecondsField
                label="Power check interval while idle"
                value={hostPowerMonitorIdleIntervalSeconds}
                min={5}
                step={30}
                onCommit={(seconds) =>
                  updateSettings(
                    backgroundActivityOverrideSettings(settings, {
                      hostPowerMonitorIdleInterval: Duration.seconds(seconds),
                    }),
                  )
                }
              />
            </div>

            <div className="grid gap-0 border-t sm:grid-cols-2">
              {BACKGROUND_ACTIVITY_BOOLEAN_OVERRIDES.map(({ key, label }) => (
                <label
                  key={key}
                  className="flex items-center justify-between gap-3 border-b px-4 py-3 last:border-b-0 sm:border-r sm:even:border-r-0"
                >
                  <span className="text-sm font-medium">{label}</span>
                  <Switch
                    checked={resolvedBackgroundActivity[key]}
                    onCheckedChange={(checked) =>
                      updateSettings(
                        backgroundActivityOverrideSettings(settings, {
                          [key]: Boolean(checked),
                        }),
                      )
                    }
                    aria-label={label}
                  />
                </label>
              ))}
            </div>
          </fieldset>
        </DialogPanel>
        <DialogFooter>
          <Button
            variant="outline"
            disabled={!canWriteSettings}
            onClick={() => updateSettings(resetBackgroundActivitySettings())}
          >
            Reset all
          </Button>
          <Button onClick={() => onOpenChange(false)}>Done</Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export function AppearanceSettingsPanel() {
  const {
    appearanceMode,
    refreshTheme,
    resolvedTheme,
    setAppearanceMode,
    setTheme,
    setThemeHalf,
    theme,
    themeHalves,
  } = useTheme();
  const customThemes = useCustomThemes();
  const [isImportThemeOpen, setIsImportThemeOpen] = useState(false);
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const environmentStageLabel = useEnvironmentStageLabel();
  const showEnvironmentIdentification =
    resolveSidebarStageBackdropVariant(environmentStageLabel) !== null;
  const supportsStagePill =
    resolveEnvironmentIdentificationPillLabel(environmentStageLabel) !== null;
  const identification =
    settings.environmentIdentificationMode === "pill" && !supportsStagePill
      ? "none"
      : settings.environmentIdentificationMode;
  const glassOpacityRatio =
    (settings.glassOpacity - MIN_GLASS_OPACITY) / (MAX_GLASS_OPACITY - MIN_GLASS_OPACITY);
  const glassOpacitySliderStyle = {
    "--settings-slider-progress": `${glassOpacityRatio * 100}%`,
    "--settings-slider-fill-offset": `${0.5 - glassOpacityRatio}rem`,
  } as CSSProperties;
  const appearanceContrastRatio =
    (settings.appearanceContrast - MIN_APPEARANCE_CONTRAST) /
    (MAX_APPEARANCE_CONTRAST - MIN_APPEARANCE_CONTRAST);
  const appearanceContrastSliderStyle = {
    "--settings-slider-progress": `${appearanceContrastRatio * 100}%`,
    "--settings-slider-fill-offset": `${0.5 - appearanceContrastRatio}rem`,
  } as CSSProperties;
  const panelAnimationDurationRatio =
    (settings.panelAnimationDurationMs - MIN_PANEL_ANIMATION_DURATION_MS) /
    (MAX_PANEL_ANIMATION_DURATION_MS - MIN_PANEL_ANIMATION_DURATION_MS);
  const panelAnimationDurationSliderStyle = {
    "--settings-slider-progress": `${panelAnimationDurationRatio * 100}%`,
    "--settings-slider-fill-offset": `${0.5 - panelAnimationDurationRatio}rem`,
  } as CSSProperties;

  return (
    <SettingsPageContainer>
      <SettingsSection id="appearance" title="Colors & themes" variant="plain" hideTitle>
        <div id={searchableSetting("theme").id}>
          <ThemeLibrary
            appearanceMode={appearanceMode}
            customThemes={customThemes}
            initialAppearance={resolvedTheme}
            refreshTheme={refreshTheme}
            isImportOpen={isImportThemeOpen}
            setAppearanceMode={setAppearanceMode}
            setTheme={setTheme}
            setThemeHalf={setThemeHalf}
            theme={theme}
            themeHalves={themeHalves}
            onImportOpenChange={setIsImportThemeOpen}
          />
        </div>
      </SettingsSection>

      <SettingsSection id="appearance-interface" title="Interface">
        <SettingsRow
          {...searchableSetting("new-design")}
          description="True black dark mode and dimmed read chats. Off keeps the classic look."
          control={
            <Switch
              checked={settings.redesignEnabled}
              onCheckedChange={(checked) => updateSettings({ redesignEnabled: Boolean(checked) })}
              aria-label="New design"
            />
          }
        />
        <SettingsRow
          {...searchableSetting("new-chat-dashboard")}
          description="Activity and usage cards over the horizon on an empty new chat."
          control={
            <Switch
              checked={settings.newChatDashboardEnabled}
              onCheckedChange={(checked) =>
                updateSettings({ newChatDashboardEnabled: Boolean(checked) })
              }
              aria-label="New chat dashboard"
            />
          }
        />
        <SettingsRow
          {...searchableSetting("chat-backdrop")}
          description="Keep the dimmed horizon behind conversations and the Board on this device. It follows the turn: moving while the agent works, brighter while it waits on you."
          control={
            <Switch
              checked={settings.chatBackdropEnabled}
              onCheckedChange={(checked) =>
                updateSettings({ chatBackdropEnabled: Boolean(checked) })
              }
              aria-label="Chat backdrop"
            />
          }
        />
        <SettingsRow
          {...searchableSetting("website-icons")}
          description="Real site icons instead of letter tiles. Fetching them tells Google's icon service, or the site itself, which sites appear in your chats."
          control={
            <Switch
              checked={settings.websiteIconsEnabled}
              onCheckedChange={(checked) =>
                updateSettings({ websiteIconsEnabled: Boolean(checked) })
              }
              aria-label="Website icons"
            />
          }
        />
        <SettingsRow
          {...searchableSetting("chat-row-look")}
          description="Working chats glow softly in the list and the open chat shows its own effect, on this device only."
          control={
            <Switch
              checked={settings.chatRowLook !== "classic"}
              onCheckedChange={(checked) =>
                updateSettings({ chatRowLook: checked ? "bold" : "classic" })
              }
              aria-label="Chat backgrounds"
            />
          }
        />
        <SettingsRow
          {...searchableSetting("chat-width")}
          description="Set how wide messages and the composer can grow on large screens."
          resetAction={
            settings.chatWidth !== DEFAULT_UNIFIED_SETTINGS.chatWidth ? (
              <SettingResetButton
                label="chat width"
                onClick={() => updateSettings({ chatWidth: DEFAULT_UNIFIED_SETTINGS.chatWidth })}
              />
            ) : null
          }
          control={
            <div className="w-full sm:w-40">
              <Select
                value={settings.chatWidth}
                onValueChange={(value) => {
                  if (value === "comfortable" || value === "wide" || value === "full")
                    updateSettings({ chatWidth: value });
                }}
              >
                <SelectTrigger size="sm" className="w-full min-w-0" aria-label="Chat width">
                  <SelectValue>{CHAT_WIDTH_LABELS[settings.chatWidth]}</SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  <SelectItem value="comfortable">Comfortable (default)</SelectItem>
                  <SelectItem value="wide">Wide</SelectItem>
                  <SelectItem value="full">Full</SelectItem>
                </SelectPopup>
              </Select>
            </div>
          }
        />
        <SettingsRow
          {...searchableSetting("screen-recording-privacy")}
          description="Mask chat titles, project and computer names, and paths in navigation. Messages, files, previews, and requests you answer stay visible."
          control={
            <Switch
              checked={settings.screenRecordingPrivacy}
              onCheckedChange={(checked) =>
                updateSettings({ screenRecordingPrivacy: Boolean(checked) })
              }
              aria-label="Screen recording privacy"
            />
          }
        />
        <SettingsAdvanced
          id="advanced-interface"
          label="Advanced interface settings"
          summary="Contrast, glass opacity, and computer label"
          targetIds={[
            "setting-appearance-contrast",
            "setting-glass-opacity",
            "environment-identification",
          ]}
        >
          <SettingsRow
            {...searchableSetting("setting-appearance-contrast")}
            description="Adjust the contrast of colors and borders across the interface."
            resetAction={
              settings.appearanceContrast !== DEFAULT_UNIFIED_SETTINGS.appearanceContrast ? (
                <SettingResetButton
                  label="contrast"
                  onClick={() =>
                    updateSettings({
                      appearanceContrast: DEFAULT_UNIFIED_SETTINGS.appearanceContrast,
                    })
                  }
                />
              ) : null
            }
            control={
              <div className="flex w-full items-center gap-3 sm:w-52">
                <output
                  className="min-w-12 rounded-md bg-muted px-2 py-1 text-center font-mono text-xs font-medium tabular-nums text-foreground"
                  htmlFor="appearance-contrast"
                >
                  {settings.appearanceContrast}%
                </output>
                <input
                  aria-label="Contrast"
                  className="settings-slider min-w-0 flex-1"
                  id="appearance-contrast"
                  max={MAX_APPEARANCE_CONTRAST}
                  min={MIN_APPEARANCE_CONTRAST}
                  onChange={(event) => {
                    const appearanceContrast = Number(event.currentTarget.value);
                    if (
                      Number.isInteger(appearanceContrast) &&
                      appearanceContrast >= MIN_APPEARANCE_CONTRAST &&
                      appearanceContrast <= MAX_APPEARANCE_CONTRAST
                    ) {
                      updateSettings({ appearanceContrast });
                    }
                  }}
                  step={5}
                  style={appearanceContrastSliderStyle}
                  type="range"
                  value={settings.appearanceContrast}
                />
              </div>
            }
          />
          <SettingsRow
            {...searchableSetting("setting-glass-opacity")}
            description="Higher values make menus, dialogs, and the composer more solid."
            resetAction={
              settings.glassOpacity !== DEFAULT_UNIFIED_SETTINGS.glassOpacity ? (
                <SettingResetButton
                  label="glass opacity"
                  onClick={() =>
                    updateSettings({ glassOpacity: DEFAULT_UNIFIED_SETTINGS.glassOpacity })
                  }
                />
              ) : null
            }
            control={
              <div className="flex w-full items-center gap-3 sm:w-52">
                <output
                  className="min-w-12 rounded-md bg-muted px-2 py-1 text-center font-mono text-xs font-medium tabular-nums text-foreground"
                  htmlFor="glass-opacity"
                >
                  {settings.glassOpacity}%
                </output>
                <input
                  aria-label="Glass opacity"
                  className="settings-slider min-w-0 flex-1"
                  id="glass-opacity"
                  max={MAX_GLASS_OPACITY}
                  min={MIN_GLASS_OPACITY}
                  onChange={(event) => {
                    const glassOpacity = Number(event.currentTarget.value);
                    if (
                      Number.isInteger(glassOpacity) &&
                      glassOpacity >= MIN_GLASS_OPACITY &&
                      glassOpacity <= MAX_GLASS_OPACITY
                    ) {
                      updateSettings({ glassOpacity });
                    }
                  }}
                  step={5}
                  style={glassOpacitySliderStyle}
                  type="range"
                  value={settings.glassOpacity}
                />
              </div>
            }
          />
          {showEnvironmentIdentification ? (
            <SettingsRow
              {...searchableSetting("environment-identification")}
              description={
                supportsStagePill
                  ? "Choose how to identify a development build."
                  : "Show or hide the sidebar artwork."
              }
              resetAction={
                settings.environmentIdentificationMode !==
                DEFAULT_ENVIRONMENT_IDENTIFICATION_MODE ? (
                  <SettingResetButton
                    label="computer label"
                    onClick={() =>
                      updateSettings({
                        environmentIdentificationMode: DEFAULT_ENVIRONMENT_IDENTIFICATION_MODE,
                      })
                    }
                  />
                ) : null
              }
              control={
                <Select
                  value={identification}
                  onValueChange={(value) => {
                    if (value === "artwork" || value === "pill" || value === "none") {
                      updateSettings({ environmentIdentificationMode: value });
                    }
                  }}
                >
                  <SelectTrigger size="sm" className="w-full sm:w-40" aria-label="Computer label">
                    <SelectValue>{ENVIRONMENT_IDENTIFICATION_LABELS[identification]}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="end" alignItemWithTrigger={false}>
                    {Object.entries(ENVIRONMENT_IDENTIFICATION_LABELS)
                      .filter(([value]) => value !== "pill" || supportsStagePill)
                      .map(([value, label]) => (
                        <SelectItem hideIndicator key={value} value={value}>
                          {label}
                        </SelectItem>
                      ))}
                  </SelectPopup>
                </Select>
              }
            />
          ) : null}
        </SettingsAdvanced>
      </SettingsSection>

      <SettingsSection id="motion" title="Motion">
        <SettingsRow
          {...searchableSetting("panel-animations")}
          description="Set how fast panels open and close."
          control={
            <div className="grid w-full grid-cols-[5rem_minmax(0,1fr)] items-center gap-3 sm:w-auto sm:grid-cols-[7rem_13rem] sm:gap-4">
              <PanelAnimationsPreview durationMs={settings.panelAnimationDurationMs} />
              <div className="flex w-full items-center gap-3">
                <output
                  className="min-w-16 rounded-md bg-muted px-2 py-1 text-center font-mono text-xs font-medium tabular-nums text-foreground"
                  htmlFor="panel-animation-duration"
                >
                  {settings.panelAnimationDurationMs} ms
                </output>
                <input
                  aria-label="Panel animation duration"
                  className="settings-slider min-w-0 flex-1"
                  id="panel-animation-duration"
                  max={MAX_PANEL_ANIMATION_DURATION_MS}
                  min={MIN_PANEL_ANIMATION_DURATION_MS}
                  onChange={(event) => {
                    const panelAnimationDurationMs = Number(event.currentTarget.value);
                    if (
                      Number.isInteger(panelAnimationDurationMs) &&
                      panelAnimationDurationMs >= MIN_PANEL_ANIMATION_DURATION_MS &&
                      panelAnimationDurationMs <= MAX_PANEL_ANIMATION_DURATION_MS
                    ) {
                      updateSettings({ panelAnimationDurationMs });
                    }
                  }}
                  step={25}
                  style={panelAnimationDurationSliderStyle}
                  type="range"
                  value={settings.panelAnimationDurationMs}
                />
              </div>
            </div>
          }
          resetAction={
            settings.panelAnimationDurationMs !==
            DEFAULT_UNIFIED_SETTINGS.panelAnimationDurationMs ? (
              <SettingResetButton
                label="panel animations"
                onClick={() =>
                  updateSettings({
                    panelAnimationDurationMs: DEFAULT_UNIFIED_SETTINGS.panelAnimationDurationMs,
                  })
                }
              />
            ) : null
          }
        />
        <SettingsRow
          {...searchableSetting("sidebar-peek")}
          description="While the sidebar is hidden, slide it out when the pointer rests on the window's left edge. It slides away when the pointer leaves."
          control={
            <Switch
              checked={settings.sidebarPeekEnabled}
              onCheckedChange={(checked) =>
                updateSettings({ sidebarPeekEnabled: Boolean(checked) })
              }
              aria-label="Sidebar peek"
            />
          }
        />
      </SettingsSection>

      <TypographySection />

      <HarnessThemeSettings />
    </SettingsPageContainer>
  );
}

function useFontDefaultFamilies() {
  const settings = useScopedSettings();
  // An unset preference shows the font it resolves to on this machine; the
  // default stacks are the platform's own faces, so the name is probed, not
  // hardcoded.
  const defaults = useMemo(
    () => ({
      sans: resolveDefaultFamilyLabel(DEFAULT_SANS_FONT_STACK) ?? "System default",
      code: resolveDefaultFamilyLabel(DEFAULT_CODE_FONT_STACK) ?? "System monospace",
    }),
    [],
  );
  return {
    sans: defaults.sans,
    code: defaults.code,
    // The composer inherits whatever the interface preference resolves to.
    interfaceFamily: settings.fontFamilySans.trim() || defaults.sans,
  };
}

function InterfaceFontRow({ preview }: { preview?: ReactNode }) {
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const defaults = useFontDefaultFamilies();
  return (
    <FontFamilySettingsRow
      {...searchableSetting("interface-font")}
      description="Everything outside code blocks and the terminal."
      defaultFamily={defaults.sans}
      defaultValue={DEFAULT_UNIFIED_SETTINGS.fontFamilySans}
      value={settings.fontFamilySans}
      onValueChange={(fontFamilySans) => updateSettings({ fontFamilySans })}
      onReset={() =>
        updateSettings({
          fontFamilySans: DEFAULT_UNIFIED_SETTINGS.fontFamilySans,
          fontSizeInterface: DEFAULT_UNIFIED_SETTINGS.fontSizeInterface,
        })
      }
      size={{
        label: "Interface font size",
        min: MIN_INTERFACE_FONT_SIZE,
        max: MAX_INTERFACE_FONT_SIZE,
        value: settings.fontSizeInterface,
        defaultValue: DEFAULT_UNIFIED_SETTINGS.fontSizeInterface,
        onChange: (fontSizeInterface) => updateSettings({ fontSizeInterface }),
      }}
      {...(preview !== undefined ? { preview } : {})}
    />
  );
}

function PromptFontRow() {
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const defaults = useFontDefaultFamilies();
  return (
    <FontFamilySettingsRow
      {...searchableSetting("prompt-font")}
      description="Only the box you write prompts in. Mono works well here."
      defaultFamily={defaults.interfaceFamily}
      defaultValue={DEFAULT_UNIFIED_SETTINGS.fontFamilyComposer}
      value={settings.fontFamilyComposer}
      onValueChange={(fontFamilyComposer) => updateSettings({ fontFamilyComposer })}
      onReset={() =>
        updateSettings({
          fontFamilyComposer: DEFAULT_UNIFIED_SETTINGS.fontFamilyComposer,
          fontSizePrompt: DEFAULT_UNIFIED_SETTINGS.fontSizePrompt,
        })
      }
      size={{
        label: "Prompt font size",
        min: MIN_PROMPT_FONT_SIZE,
        max: MAX_PROMPT_FONT_SIZE,
        value: settings.fontSizePrompt,
        defaultValue: DEFAULT_UNIFIED_SETTINGS.fontSizePrompt,
        onChange: (fontSizePrompt) => updateSettings({ fontSizePrompt }),
      }}
      preview={<PromptFontPreview />}
    />
  );
}

function CodeFontRow({
  title,
  description = "Code blocks, diffs, and file previews.",
  preview,
}: {
  title?: string;
  description?: string;
  preview?: ReactNode;
}) {
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const defaults = useFontDefaultFamilies();
  return (
    <FontFamilySettingsRow
      {...searchableSetting("code-font")}
      {...(title !== undefined ? { title } : {})}
      description={description}
      defaultFamily={defaults.code}
      defaultValue={DEFAULT_UNIFIED_SETTINGS.fontFamilyCode}
      value={settings.fontFamilyCode}
      onValueChange={(fontFamilyCode) => updateSettings({ fontFamilyCode })}
      onReset={() =>
        updateSettings({
          fontFamilyCode: DEFAULT_UNIFIED_SETTINGS.fontFamilyCode,
          fontSizeCode: DEFAULT_UNIFIED_SETTINGS.fontSizeCode,
        })
      }
      requireMonospace
      size={{
        label: "Code font size",
        min: MIN_CODE_FONT_SIZE,
        max: MAX_CODE_FONT_SIZE,
        value: settings.fontSizeCode,
        defaultValue: DEFAULT_UNIFIED_SETTINGS.fontSizeCode,
        onChange: (fontSizeCode) => updateSettings({ fontSizeCode }),
      }}
      preview={preview ?? <CodeFontPreview />}
    />
  );
}

function TerminalFontRow() {
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const defaults = useFontDefaultFamilies();
  return (
    <FontFamilySettingsRow
      {...searchableSetting("terminal-font")}
      description="Terminal output, independent from code blocks and diffs."
      defaultFamily={defaults.code}
      defaultValue={DEFAULT_UNIFIED_SETTINGS.fontFamilyTerminal}
      value={settings.fontFamilyTerminal}
      onValueChange={(fontFamilyTerminal) => updateSettings({ fontFamilyTerminal })}
      onReset={() =>
        updateSettings({
          fontFamilyTerminal: DEFAULT_UNIFIED_SETTINGS.fontFamilyTerminal,
          fontSizeTerminal: DEFAULT_UNIFIED_SETTINGS.fontSizeTerminal,
        })
      }
      requireMonospace
      size={{
        label: "Terminal font size",
        min: MIN_TERMINAL_FONT_SIZE,
        max: MAX_TERMINAL_FONT_SIZE,
        value: settings.fontSizeTerminal,
        defaultValue: DEFAULT_UNIFIED_SETTINGS.fontSizeTerminal,
        onChange: (fontSizeTerminal) => updateSettings({ fontSizeTerminal }),
      }}
      preview={
        <TerminalFontPreview
          family={resolveTerminalFontPreference({
            advanced: true,
            code: settings.fontFamilyCode,
            terminal: settings.fontFamilyTerminal,
          })}
          size={settings.fontSizeTerminal}
        />
      }
    />
  );
}

function FontSmoothingRow() {
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  if (!isMacPlatform(navigator.platform)) return null;
  return (
    <SettingsRow
      {...searchableSetting("font-smoothing")}
      description="Use thinner grayscale text smoothing instead of the macOS default."
      resetAction={
        settings.fontSmoothing !== DEFAULT_UNIFIED_SETTINGS.fontSmoothing ? (
          <SettingResetButton
            label="font smoothing"
            onClick={() =>
              updateSettings({ fontSmoothing: DEFAULT_UNIFIED_SETTINGS.fontSmoothing })
            }
          />
        ) : null
      }
      control={
        <Switch
          checked={settings.fontSmoothing}
          onCheckedChange={(checked) => updateSettings({ fontSmoothing: Boolean(checked) })}
          aria-label="Font smoothing"
        />
      }
    />
  );
}

function WordWrapRow() {
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      {...searchableSetting("word-wrap")}
      description="Wrap long lines in code blocks, tables, diffs, and file previews by default."
      resetAction={
        settings.wordWrap !== DEFAULT_UNIFIED_SETTINGS.wordWrap ? (
          <SettingResetButton
            label="word wrapping"
            onClick={() => updateSettings({ wordWrap: DEFAULT_UNIFIED_SETTINGS.wordWrap })}
          />
        ) : null
      }
      control={
        <Switch
          checked={settings.wordWrap}
          onCheckedChange={(checked) => updateSettings({ wordWrap: Boolean(checked) })}
          aria-label="Wrap code, tables, diffs, and file previews by default"
        />
      }
    />
  );
}

function FontSettingsGroup() {
  return (
    <>
      <InterfaceFontRow />
      <PromptFontRow />
      <CodeFontRow />
      <TerminalFontRow />
      <FontSmoothingRow />
    </>
  );
}

/**
 * The two-font view: one sans, one monospace. The prompt follows the
 * interface font and the terminal follows the monospace font, so the demos
 * under each row show every surface the choice reaches.
 */
function SimpleFontRows() {
  const settings = useScopedSettings();
  return (
    <>
      <InterfaceFontRow preview={<PromptFontPreview />} />
      <CodeFontRow
        title="Monospace font"
        description="Code blocks, diffs, file previews, and the terminal."
        preview={
          <>
            <CodeFontPreview />
            <TerminalFontPreview
              family={resolveTerminalFontPreference({
                advanced: false,
                code: settings.fontFamilyCode,
                terminal: settings.fontFamilyTerminal,
              })}
              size={resolveTerminalFontSizePreference({
                advanced: false,
                code: settings.fontSizeCode,
                terminal: settings.fontSizeTerminal,
              })}
            />
          </>
        }
      />
    </>
  );
}

// Font smoothing only renders on macOS, so a search jump to it elsewhere
// must not flip the section - the target would never mount to be scrolled to.
const ADVANCED_TYPOGRAPHY_TARGET_IDS: ReadonlySet<string> = new Set([
  "prompt-font",
  "terminal-font",
  ...(typeof navigator !== "undefined" && isMacPlatform(navigator.platform)
    ? ["font-smoothing"]
    : []),
]);

/**
 * The two-font view by default - one sans, one monospace, each cascading to
 * every surface it reaches - with an Advanced switch in the section header
 * that reveals the per-surface override rows. The choice persists locally,
 * and a settings-search jump to an override row flips Advanced on so the
 * target exists to scroll to.
 */
function TypographySection() {
  const [advanced, setAdvanced] = useLocalStorage(
    TYPOGRAPHY_ADVANCED_STORAGE_KEY,
    false,
    Schema.Boolean,
  );
  const searchTargetId = useSettingsSearchTargetId();
  // Flip Advanced on once per search jump so the hidden target can mount and
  // scroll; tracking the handled id lets the user turn it back off without
  // the still-set target immediately re-expanding the section.
  const lastExpandedTargetRef = useRef<string | null>(null);
  useEffect(() => {
    if (searchTargetId === null) {
      // The jump was handled; a later one to the same row expands it again.
      lastExpandedTargetRef.current = null;
      return;
    }
    if (!ADVANCED_TYPOGRAPHY_TARGET_IDS.has(searchTargetId)) return;
    if (lastExpandedTargetRef.current === searchTargetId) return;
    lastExpandedTargetRef.current = searchTargetId;
    setAdvanced(true);
  }, [searchTargetId, setAdvanced]);
  return (
    <SettingsSection
      id="typography"
      title="Typography"
      headerAction={
        <label className="flex cursor-pointer items-center gap-2 text-xs font-medium text-muted-foreground">
          Advanced
          <Switch
            checked={advanced}
            onCheckedChange={(checked) => setAdvanced(Boolean(checked))}
            aria-label="Show advanced typography settings"
          />
        </label>
      }
    >
      {advanced ? <FontSettingsGroup /> : <SimpleFontRows />}
      <WordWrapRow />
    </SettingsSection>
  );
}

export function FontFamilySettingsRow({
  id,
  title,
  description,
  defaultFamily,
  defaultValue,
  preview,
  value,
  onValueChange,
  onReset,
  requireMonospace = false,
  size,
}: {
  id?: string;
  title: string;
  description: string;
  /** What an unset preference renders as, e.g. "Menlo". */
  defaultFamily: string;
  /** The persisted family value supplied by the unified settings defaults. */
  defaultValue: string;
  preview?: ReactNode;
  value: string;
  onValueChange: (value: string) => void;
  onReset: () => void;
  requireMonospace?: boolean;
  size: {
    label: string;
    min: number;
    max: number;
    value: number;
    defaultValue: number;
    onChange: (v: number) => void;
  };
}) {
  const trimmed = value.trim();
  // The fallback input edits a draft; the preference only commits once typing
  // pauses and the text probes as an available font (or is an explicit
  // clear), so the current font holds and nothing reflows mid-word.
  const [draft, setDraft] = useState(value);
  const [draftSettled, setDraftSettled] = useState(true);
  const commitTimerRef = useRef<number | null>(null);
  // Only a committed external value replaces the edit and cancels its timer.
  useLayoutEffect(() => {
    setDraft(value);
    setDraftSettled(true);
    return () => {
      if (commitTimerRef.current !== null) {
        window.clearTimeout(commitTimerRef.current);
        commitTimerRef.current = null;
      }
    };
  }, [value]);
  const acceptsFamily = (candidate: string) =>
    isFontFamilyAvailable(candidate) && (!requireMonospace || isMonospaceFamily(candidate));
  const commitDraft = (next: string) => {
    setDraftSettled(true);
    // A rejected name stays in the field, flagged: the terminal would silently
    // fall back to its default, so the row must not claim it took the value.
    if (next.trim().length === 0 || acceptsFamily(next)) {
      onValueChange(next);
    }
  };
  const flushDraft = () => {
    if (commitTimerRef.current === null) return;
    window.clearTimeout(commitTimerRef.current);
    commitTimerRef.current = null;
    commitDraft(draft);
  };
  const draftTrimmed = draft.trim();
  // Flag an unknown name only once typing pauses, and never for an empty
  // field - that is the starting state, not a rejected entry.
  const draftPending = draftSettled && draftTrimmed.length > 0 && draftTrimmed !== trimmed;
  const resetToDefault = () => {
    if (commitTimerRef.current !== null) {
      window.clearTimeout(commitTimerRef.current);
      commitTimerRef.current = null;
    }
    setDraft(defaultValue);
    setDraftSettled(true);
    onReset();
  };
  const resetAction =
    value !== defaultValue || size.value !== size.defaultValue ? (
      <SettingResetButton label={title.toLowerCase()} onClick={resetToDefault} />
    ) : null;
  const fontEnumeration = useFontEnumeration();
  // Everyone starts on the plain input; focusing it is the user gesture that
  // runs font discovery. Where the engine can enumerate, the control then
  // upgrades to the picker - popped open when the swap happens under focus,
  // so the interaction continues without a second click.
  const inputFocusedRef = useRef(false);
  const familyControl =
    fontEnumeration.status === "granted" ? (
      <FontFamilyPicker
        ariaLabel={`${title} family`}
        defaultFamily={defaultFamily}
        selectedFamily={trimmed}
        requireMonospace={requireMonospace}
        initialOpen={inputFocusedRef.current}
        onSelect={onValueChange}
      />
    ) : (
      <Input
        size="sm"
        aria-label={`${title} family`}
        aria-invalid={draftPending || undefined}
        autoCapitalize="off"
        autoComplete="off"
        className="min-w-0 flex-1"
        maxLength={200}
        onFocus={() => {
          inputFocusedRef.current = true;
          discoverInstalledFonts();
        }}
        onBlur={() => {
          inputFocusedRef.current = false;
          flushDraft();
        }}
        onChange={(event) => {
          const next = event.currentTarget.value;
          setDraft(next);
          setDraftSettled(false);
          if (commitTimerRef.current !== null) {
            window.clearTimeout(commitTimerRef.current);
          }
          commitTimerRef.current = window.setTimeout(() => {
            commitTimerRef.current = null;
            commitDraft(next);
          }, 400);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") flushDraft();
          if (event.key === "Escape") {
            // Discard uncommitted typing without closing the settings page,
            // which is what an unhandled Escape does.
            event.preventDefault();
            event.stopPropagation();
            if (commitTimerRef.current !== null) {
              window.clearTimeout(commitTimerRef.current);
              commitTimerRef.current = null;
            }
            setDraft(value);
            setDraftSettled(true);
          }
        }}
        placeholder={defaultFamily}
        spellCheck={false}
        value={draft}
      />
    );
  const control = (
    <div className="flex w-full items-center gap-2 sm:w-auto">
      <div className="min-w-0 flex-1 sm:w-44 sm:flex-none">{familyControl}</div>
      <Select
        value={String(size.value)}
        onValueChange={(next) => {
          if (typeof next !== "string") return;
          const parsed = Number(next);
          if (Number.isInteger(parsed) && parsed >= size.min && parsed <= size.max) {
            size.onChange(parsed);
          }
        }}
      >
        <SelectTrigger size="sm" className="w-22 shrink-0" aria-label={size.label}>
          <SelectValue>{size.value} px</SelectValue>
        </SelectTrigger>
        <SelectPopup align="end" alignItemWithTrigger={false}>
          {Array.from({ length: size.max - size.min + 1 }, (_, index) => size.min + index).map(
            (px) => (
              <SelectItem hideIndicator key={px} value={String(px)}>
                {px} px
              </SelectItem>
            ),
          )}
        </SelectPopup>
      </Select>
    </div>
  );
  return (
    <SettingsRow
      {...(id !== undefined ? { id } : {})}
      title={title}
      description={description}
      resetAction={resetAction}
      control={control}
    >
      {preview}
    </SettingsRow>
  );
}

const AUTO_SETTLE_DEFAULT_DAYS = DEFAULT_UNIFIED_SETTINGS.sidebarAutoSettleAfterDays ?? 3;

// The legacy rows sit behind the fold, so a settings-search jump has to
// expand the section before its target can mount and scroll.
const LEGACY_FEATURE_TARGET_IDS: ReadonlySet<string> = new Set([
  "legacy-plan-mode",
  "legacy-context-window-indicator",
  "legacy-sidebar",
]);

/**
 * Retired features kept only for users who still depend on them. Collapsed by
 * default so they stay out of the everyday settings path; a settings-search
 * jump to one of the rows unfolds the section.
 */
function LegacyFeaturesSection() {
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const [open, setOpen] = useState(false);
  const searchTargetId = useSettingsSearchTargetId();
  const targetRef = useSettingsSearchTarget<HTMLElement>("legacy-features");
  // Unfold once per search jump; tracking the handled id lets the user fold
  // the section back up without the still-set target immediately reopening it.
  const lastExpandedTargetRef = useRef<string | null>(null);
  useEffect(() => {
    if (searchTargetId === null) {
      // A handled jump clears the target; forgetting it here lets a later
      // jump to the same row expand the section again.
      lastExpandedTargetRef.current = null;
      return;
    }
    if (!LEGACY_FEATURE_TARGET_IDS.has(searchTargetId)) return;
    if (lastExpandedTargetRef.current === searchTargetId) return;
    lastExpandedTargetRef.current = searchTargetId;
    setOpen(true);
  }, [searchTargetId]);

  return (
    <section id="legacy-features" ref={targetRef} tabIndex={-1} className="space-y-2.5">
      <Collapsible open={open} onOpenChange={setOpen}>
        <CollapsibleTrigger className="group flex min-h-8 w-full items-center gap-2 px-3 sm:px-4">
          <h2 className="text-sm font-normal text-foreground/70 transition-colors group-hover:text-foreground">
            Legacy features
          </h2>
          <ChevronRightIcon className="size-4 text-muted-foreground transition-transform duration-200 group-data-panel-open:rotate-90" />
        </CollapsibleTrigger>
        <CollapsiblePanel>
          <SettingsGroup>
            <SettingsRow
              {...searchableSetting("legacy-plan-mode")}
              description="Restore Build/Plan, /plan, /default, and Shift+Tab. Off uses build mode."
              control={
                <Switch
                  checked={settings.planModeEnabled}
                  onCheckedChange={(checked) => {
                    updateSettings({ planModeEnabled: Boolean(checked) });
                  }}
                  aria-label="Plan mode (legacy)"
                />
              }
            />
            <SettingsRow
              {...searchableSetting("legacy-context-window-indicator")}
              description="Shows context window usage as a circular indicator in the composer."
              control={
                <Switch
                  checked={settings.contextWindowMeterEnabled}
                  onCheckedChange={(checked) =>
                    updateSettings({ contextWindowMeterEnabled: Boolean(checked) })
                  }
                  aria-label="Context window indicator (legacy)"
                />
              }
            />
            <SettingsRow
              {...searchableSetting("legacy-sidebar")}
              description="Restore per-project chat trees instead of the default flat sidebar."
              control={
                <Switch
                  checked={settings.legacySidebarEnabled}
                  onCheckedChange={(checked) =>
                    updateSettings({ legacySidebarEnabled: Boolean(checked) })
                  }
                  aria-label="Sidebar (legacy)"
                />
              }
            />
          </SettingsGroup>
        </CollapsiblePanel>
      </Collapsible>
    </section>
  );
}

function OverviewSettingsRow() {
  const [enabled, setEnabled] = useOverviewEnabled();
  return (
    <SettingsRow
      {...searchableSetting("overview")}
      description="See what your agents have done across computers, answer requests and ask about your chats. Saved on this device."
      control={
        <Switch
          checked={enabled}
          onCheckedChange={(checked) => setEnabled(Boolean(checked))}
          aria-label="Overview"
        />
      }
    />
  );
}

/** What new chats start with, plus updates, background work, and About. */
export function GeneralSettingsPanel() {
  const canWriteSettings = useScopedSettingsWriteAllowed();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings((patch) => patch.addProjectBaseDirectory);
  const navigate = useNavigate();
  const { scope, environment, connectedEnvironments, target, targets } = useSettingsScope();
  // The representative environment supplies the provider list for pickers;
  // a fanned-out model choice is validated against every target before it
  // is written. Per-machine tuning (background activity overrides) still
  // needs exactly one environment.
  const environmentId = environment?.environmentId ?? null;
  const isEnvironmentScope = scope.environmentIds.length === 1 && environmentId !== null;
  const hasServerTargets = connectedEnvironments.length > 0;
  const [backgroundActivityDialogOpen, setBackgroundActivityDialogOpen] = useState(false);
  const serverProviders = environment?.serverConfig?.providers ?? EMPTY_SERVER_PROVIDERS;
  const supportsRestartContinuation =
    connectedEnvironments.length > 0 &&
    connectedEnvironments.every(
      (target) => target.serverConfig?.environment.capabilities.threadRestartContinuation === true,
    );
  // Desktop-hosted servers leave this to the app, so only other hosts offer the server toggle.
  const supportsServerKeepAwake = connectedEnvironments.some(
    (target) => target.serverConfig?.environment.capabilities.serverKeepAwake === true,
  );

  const textGenerationProviders = serverProviders.filter(
    (provider) => provider.supportsTextGeneration !== false,
  );
  const textGenerationModelSelection = resolveAppModelSelectionState(
    settings,
    textGenerationProviders,
  );
  const textGenInstanceId = textGenerationModelSelection.instanceId;
  const textGenModel = textGenerationModelSelection.model;
  const textGenModelOptions = textGenerationModelSelection.options;
  const textGenerationModelInstanceEntries = sortProviderInstanceEntries(
    applyProviderInstanceSettings(
      deriveProviderInstanceEntries(textGenerationProviders),
      settings,
      target?.projectId ?? null,
    ),
  );
  const hasTextGenerationProvider = textGenerationModelInstanceEntries.some(
    (entry) => entry.enabled && entry.isAvailable,
  );
  const textGenInstanceEntry = textGenerationModelInstanceEntries.find(
    (entry) => entry.instanceId === textGenInstanceId,
  );
  const textGenProvider: ProviderDriverKind =
    textGenInstanceEntry?.driverKind ?? DEFAULT_DRIVER_KIND;
  const textGenerationModelOptionsByInstance = getCustomModelOptionsByInstance(
    settings,
    textGenerationProviders,
    textGenInstanceId,
    textGenModel,
  );
  const isTextGenerationModelDirty = !Equal.equals(
    settings.textGenerationModelSelection ?? null,
    DEFAULT_UNIFIED_SETTINGS.textGenerationModelSelection ?? null,
  );
  const textGenerationModelDisabledReason = useScopedModelDisabledReason(
    textGenerationModelInstanceEntries,
  );
  const resolvedBackgroundActivity = resolveServerBackgroundActivitySettings(settings);
  const activeBackgroundActivityProfile = resolvedBackgroundActivity.profile;
  const backgroundActivityProfileOption = resolveBackgroundActivityProfileOption(settings);
  const mixedBackgroundActivity = useScopedSettingsMixed(["backgroundActivity"]);
  const mixedAddProjectBaseDirectory = useScopedSettingsMixed(["addProjectBaseDirectory"]);
  const mixedTextGenerationModel = useScopedSettingsMixed(["textGenerationModelSelection"]);
  const sameTextModel =
    targets.length < 2 ||
    targets.every(({ settings }) => {
      const choice = settings.textGenerationModelSelection;
      return choice.instanceId === textGenInstanceId && choice.model === textGenModel;
    });
  // Never chosen (null) counts as off.
  const mixedWorkflowsBeta = targets.some(
    (item) => (item.settings.workflowsBeta === true) !== settings.workflowsBeta,
  );
  const backgroundActivityDescription =
    backgroundActivityProfileOption === "advanced"
      ? `${ADVANCED_BACKGROUND_ACTIVITY_DESCRIPTION} Shared policy: ${
          BACKGROUND_ACTIVITY_PROFILE_LABELS[activeBackgroundActivityProfile]
        }.`
      : BACKGROUND_ACTIVITY_PROFILE_DESCRIPTIONS[resolvedBackgroundActivity.profile];
  const canResetBackgroundActivity = !Equal.equals(
    settings.backgroundActivity,
    DEFAULT_UNIFIED_SETTINGS.backgroundActivity,
  );

  return (
    <SettingsPageContainer>
      <ProjectDefaultsSettings
        category="general"
        newChatRows={
          <>
            <SettingsRow
              serverScoped
              settingKeys={["newWorktreesStartFromOrigin"]}
              {...searchableSetting("start-from-origin")}
              description="Creates the worktree from the latest matching branch on origin instead of your local branch."
              resetAction={
                settings.newWorktreesStartFromOrigin !==
                DEFAULT_UNIFIED_SETTINGS.newWorktreesStartFromOrigin ? (
                  <SettingResetButton
                    label="new worktrees start from origin"
                    onClick={() =>
                      updateSettings({
                        newWorktreesStartFromOrigin:
                          DEFAULT_UNIFIED_SETTINGS.newWorktreesStartFromOrigin,
                      })
                    }
                  />
                ) : null
              }
              control={
                <ScopedSwitch
                  settingKeys={["newWorktreesStartFromOrigin"]}
                  checked={settings.newWorktreesStartFromOrigin}
                  onCheckedChange={(checked) =>
                    updateSettings({ newWorktreesStartFromOrigin: Boolean(checked) })
                  }
                  aria-label="Start new worktrees from origin by default"
                />
              }
            />
            <SettingsRow
              serverScoped
              settingKeys={["addProjectBaseDirectory"]}
              {...searchableSetting("add-project-starts-in")}
              description='Leave empty to use "~/" when the Add Project browser opens.'
              resetAction={
                settings.addProjectBaseDirectory !==
                DEFAULT_UNIFIED_SETTINGS.addProjectBaseDirectory ? (
                  <SettingResetButton
                    label="add project base directory"
                    onClick={() =>
                      updateSettings({
                        addProjectBaseDirectory: DEFAULT_UNIFIED_SETTINGS.addProjectBaseDirectory,
                      })
                    }
                  />
                ) : null
              }
              control={
                <DraftInput
                  size="sm"
                  className="w-full sm:w-40"
                  value={mixedAddProjectBaseDirectory ? "" : settings.addProjectBaseDirectory}
                  onCommit={(next) => updateSettings({ addProjectBaseDirectory: next })}
                  placeholder={mixedAddProjectBaseDirectory ? "Mixed" : "~/"}
                  spellCheck={false}
                  aria-label="Add project base directory"
                />
              }
            />
          </>
        }
      />

      <SettingsSection id="text-generation" title="Text generation">
        <SettingsRow
          serverScoped
          settingKeys={["textGenerationModelSelection"]}
          {...searchableSetting("text-generation-model")}
          description="Used for chat titles and other generated text on connected devices with this provider. Source control can override it."
          resetAction={
            hasServerTargets && isTextGenerationModelDirty ? (
              <SettingResetButton
                label="text generation model"
                onClick={() =>
                  updateSettings({
                    textGenerationModelSelection:
                      DEFAULT_UNIFIED_SETTINGS.textGenerationModelSelection,
                  })
                }
              />
            ) : null
          }
          control={
            !hasServerTargets ? (
              <span className="text-xs text-muted-foreground">
                Connect a computer to choose its text generation model.
              </span>
            ) : !hasTextGenerationProvider ? (
              <span className="text-xs text-muted-foreground">
                No agent is signed in yet. Sign in under Providers.
              </span>
            ) : (
              <div className="flex flex-wrap items-center justify-end gap-1.5">
                <ProviderModelPicker
                  environmentId={environmentId}
                  activeInstanceId={textGenInstanceId}
                  model={textGenModel}
                  lockedProvider={null}
                  instanceEntries={textGenerationModelInstanceEntries}
                  modelOptionsByInstance={textGenerationModelOptionsByInstance}
                  triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                  {...(mixedTextGenerationModel ? { triggerLabel: "Mixed" } : {})}
                  getModelDisabledReason={textGenerationModelDisabledReason}
                  {...(environmentId
                    ? {
                        onOpenProviderSetup: (instanceId: ProviderInstanceId) => {
                          void navigate({
                            to: "/settings/providers",
                            search: { environmentId, instanceId },
                          });
                        },
                      }
                    : {})}
                  onInstanceModelChange={(instanceId, model) => {
                    const reason = textGenerationModelDisabledReason(instanceId, model);
                    if (reason) {
                      toastManager.add({
                        type: "error",
                        title: "Text generation model not saved",
                        description: reason,
                      });
                      return;
                    }
                    updateSettings((current, target) => {
                      const before = current.textGenerationModelSelection;
                      const choice = pickModelSelection(before, instanceId, model);
                      if (choice === before) return { textGenerationModelSelection: choice };
                      const providers =
                        connectedEnvironments.find(
                          (item) => item.environmentId === target.environmentId,
                        )?.serverConfig?.providers ?? [];
                      return {
                        textGenerationModelSelection: resolveAppModelSelectionState(
                          {
                            ...mergeEnvironmentSettings(current, getClientSettings()),
                            textGenerationModelSelection: choice,
                          },
                          providers,
                        ),
                      };
                    });
                  }}
                />
                {textGenInstanceEntry && sameTextModel ? (
                  <TraitsPicker
                    provider={textGenProvider}
                    models={
                      // Use the exact instance's models (rather than the
                      // first-kind-match) so a custom text-gen instance like
                      // `codex_personal` gets its own model list, not the
                      // default Codex one.
                      textGenInstanceEntry?.models ?? []
                    }
                    model={textGenModel}
                    prompt=""
                    onPromptChange={() => {}}
                    modelOptions={textGenModelOptions}
                    allowPromptInjectedEffort={false}
                    planModeEnabled={
                      settings.planModeEnabled || selectsPlanAgent(textGenModelOptions)
                    }
                    triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                    onModelOptionsChange={(nextOptions) => {
                      if (targets.length > 1) {
                        updateSettings((current) => ({
                          textGenerationModelSelection: editModelOptions(
                            current.textGenerationModelSelection,
                            textGenModelOptions,
                            nextOptions,
                          ),
                        }));
                        return;
                      }
                      updateSettings({
                        textGenerationModelSelection: resolveAppModelSelectionState(
                          {
                            ...settings,
                            textGenerationModelSelection: createModelSelection(
                              textGenInstanceId,
                              textGenModel,
                              nextOptions,
                            ),
                          },
                          textGenerationProviders,
                        ),
                      });
                    }}
                  />
                ) : null}
              </div>
            )
          }
        />
        <HandoffBriefSettingsRows />
      </SettingsSection>

      <SettingsSection id="background-work" title="Updates & background work">
        {isElectron ? (
          <SettingsRow
            {...searchableSetting("keep-awake-while-working")}
            description="Keep this computer awake while an agent's turn is running. When plugged in, also while chats wait on background work. The display can still sleep, and closing a laptop's lid still sleeps it."
            control={
              <Switch
                checked={settings.keepAwakeWhileWorking}
                onCheckedChange={(checked) =>
                  updateSettings({ keepAwakeWhileWorking: Boolean(checked) })
                }
                aria-label="Keep awake while agents work"
              />
            }
          />
        ) : null}
        {supportsServerKeepAwake ? (
          <SettingsRow
            serverScoped
            settingKeys={["keepAwakeWhileAgentsWork"]}
            {...searchableSetting("keep-server-awake-while-agents-work")}
            description="Keep the server's computer from sleeping while an agent's turn runs on it, and let it sleep once they finish. Closing a laptop's lid still sleeps it."
            control={
              <ScopedSwitch
                settingKeys={["keepAwakeWhileAgentsWork"]}
                checked={settings.keepAwakeWhileAgentsWork}
                onCheckedChange={(checked) =>
                  updateSettings({ keepAwakeWhileAgentsWork: Boolean(checked) })
                }
                aria-label="Keep the server awake while agents work"
              />
            }
          />
        ) : null}
        <SettingsRow
          serverScoped
          settingKeys={["backgroundCompactionEnabled"]}
          {...searchableSetting("background-compaction")}
          description="Codex, Claude, Pi, and OpenCode 1.x can prepare summaries while they work. This reduces pauses and may use extra plan capacity."
          control={
            <ScopedSwitch
              settingKeys={["backgroundCompactionEnabled"]}
              checked={settings.backgroundCompactionEnabled}
              onCheckedChange={(checked) =>
                updateSettings({ backgroundCompactionEnabled: Boolean(checked) })
              }
              aria-label="Background compaction"
            />
          }
        />
        <SettingsRow
          serverScoped
          settingKeys={["keepIdleClaudeChatsWarm"]}
          {...searchableSetting("keep-idle-claude-chats-warm")}
          description="Keeps large idle Claude chats cached with up to two quiet pings, using a little usage while you are away. Use only with accounts you own and are allowed to use under the provider's terms."
          control={
            <ScopedSwitch
              settingKeys={["keepIdleClaudeChatsWarm"]}
              checked={settings.keepIdleClaudeChatsWarm}
              onCheckedChange={(checked) =>
                updateSettings({ keepIdleClaudeChatsWarm: Boolean(checked) })
              }
              aria-label="Keep idle Claude chats warm"
            />
          }
        />
        <SettingsRow
          serverScoped
          settingKeys={["balanceAccounts"]}
          {...searchableSetting("balance-accounts")}
          description="With two accounts of one provider, new chats, subagents and scheduled tasks start on the one with the most to spare before its reset, counting what already runs on each. Chats that already run stay on their account. Use only with accounts you own and are allowed to use under the provider's terms."
          control={
            <ScopedSwitch
              settingKeys={["balanceAccounts"]}
              checked={settings.balanceAccounts}
              onCheckedChange={(checked) => updateSettings({ balanceAccounts: Boolean(checked) })}
              aria-label="Pick the account for new chats"
            />
          }
        />
        <SettingsRow
          serverScoped
          settingKeys={["enableProviderUpdateChecks"]}
          {...searchableSetting("provider-update-checks")}
          description="Check provider CLIs for new versions and models. When off, new models may not appear."
          resetAction={
            settings.enableProviderUpdateChecks !==
            DEFAULT_UNIFIED_SETTINGS.enableProviderUpdateChecks ? (
              <SettingResetButton
                label="provider update checks"
                onClick={() =>
                  updateSettings({
                    enableProviderUpdateChecks: DEFAULT_UNIFIED_SETTINGS.enableProviderUpdateChecks,
                  })
                }
              />
            ) : null
          }
          control={
            <ScopedSwitch
              settingKeys={["enableProviderUpdateChecks"]}
              checked={settings.enableProviderUpdateChecks}
              onCheckedChange={(checked) =>
                updateSettings({ enableProviderUpdateChecks: Boolean(checked) })
              }
              aria-label="Check provider versions"
            />
          }
        />
        <SettingsRow
          serverScoped
          settingKeys={["providerIncidentsEnabled"]}
          {...searchableSetting("provider-incident-checks")}
          description="While a chat is running, check public provider status feeds and mark open incidents. No account or computer details are sent."
          resetAction={
            settings.providerIncidentsEnabled !==
            DEFAULT_UNIFIED_SETTINGS.providerIncidentsEnabled ? (
              <SettingResetButton
                label="provider incident checks"
                onClick={() =>
                  updateSettings({
                    providerIncidentsEnabled: DEFAULT_UNIFIED_SETTINGS.providerIncidentsEnabled,
                  })
                }
              />
            ) : null
          }
          control={
            <ScopedSwitch
              settingKeys={["providerIncidentsEnabled"]}
              checked={settings.providerIncidentsEnabled}
              onCheckedChange={(checked) =>
                updateSettings({ providerIncidentsEnabled: Boolean(checked) })
              }
              aria-label="Check provider incident feeds"
            />
          }
        />
        <SettingsRow
          {...searchableSetting("continue-threads-after-server-update")}
          serverScoped
          settingKeys={["continueThreadsAfterServerUpdate"]}
          description="Resume interrupted chats after an update, crash, or restart."
          status={
            !supportsRestartContinuation
              ? "Every selected computer needs an SSHCode that can continue after a restart."
              : undefined
          }
          resetAction={
            supportsRestartContinuation &&
            settings.continueThreadsAfterServerUpdate !==
              DEFAULT_UNIFIED_SETTINGS.continueThreadsAfterServerUpdate ? (
              <SettingResetButton
                label="continue chats after restarts"
                onClick={() =>
                  updateSettings({
                    continueThreadsAfterServerUpdate:
                      DEFAULT_UNIFIED_SETTINGS.continueThreadsAfterServerUpdate,
                  })
                }
              />
            ) : null
          }
          control={
            <ScopedSwitch
              settingKeys={["continueThreadsAfterServerUpdate"]}
              checked={settings.continueThreadsAfterServerUpdate}
              disabled={!supportsRestartContinuation}
              onCheckedChange={(checked) =>
                updateSettings({ continueThreadsAfterServerUpdate: Boolean(checked) })
              }
              aria-label="Continue chats after restarts"
            />
          }
        />
        <SettingsRow
          serverScoped
          settingKeys={["backgroundActivity"]}
          id={searchableSetting("background-activity").id}
          title={
            <span className="inline-flex items-center gap-1.5">
              {searchableSetting("background-activity").title}
              <PolicyTooltip>
                Decides whether checks that are due, such as Git and provider checks, may run now.
              </PolicyTooltip>
            </span>
          }
          description={backgroundActivityDescription}
          resetAction={
            canResetBackgroundActivity ? (
              <SettingResetButton
                label="background activity"
                onClick={() => updateSettings(resetBackgroundActivitySettings())}
              />
            ) : null
          }
          control={
            <>
              <Select
                value={mixedBackgroundActivity ? null : backgroundActivityProfileOption}
                onValueChange={(value) => {
                  if (value === "advanced") {
                    if (isEnvironmentScope) setBackgroundActivityDialogOpen(true);
                    return;
                  }
                  if (
                    value === "balanced" ||
                    value === "performance" ||
                    value === "battery-saver"
                  ) {
                    updateSettings(backgroundActivityProfileSettings(value));
                  }
                }}
              >
                <SelectTrigger
                  size="sm"
                  className="w-full sm:w-40"
                  aria-label="Background activity profile"
                >
                  <SelectValue>
                    {(value: BackgroundActivityProfileOption | null) =>
                      value === null ? "Mixed" : BACKGROUND_ACTIVITY_PROFILE_OPTION_LABELS[value]
                    }
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  <SelectItem hideIndicator value="balanced">
                    {BACKGROUND_ACTIVITY_PROFILE_LABELS.balanced}
                  </SelectItem>
                  <SelectItem hideIndicator value="performance">
                    {BACKGROUND_ACTIVITY_PROFILE_LABELS.performance}
                  </SelectItem>
                  <SelectItem hideIndicator value="battery-saver">
                    {BACKGROUND_ACTIVITY_PROFILE_LABELS["battery-saver"]}
                  </SelectItem>
                  <SelectItem hideIndicator value="advanced" disabled={!isEnvironmentScope}>
                    {isEnvironmentScope
                      ? BACKGROUND_ACTIVITY_PROFILE_OPTION_LABELS.advanced
                      : `${BACKGROUND_ACTIVITY_PROFILE_OPTION_LABELS.advanced} (one computer)`}
                  </SelectItem>
                </SelectPopup>
              </Select>
              {backgroundActivityProfileOption === "advanced" && isEnvironmentScope ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        size="icon-sm"
                        variant="outline"
                        aria-label="Configure advanced background activity"
                        onClick={() => setBackgroundActivityDialogOpen(true)}
                      >
                        <SettingsIcon className="size-4" />
                      </Button>
                    }
                  />
                  <TooltipPopup side="top">Configure background activity</TooltipPopup>
                </Tooltip>
              ) : null}
              <BackgroundActivityAdvancedDialog
                open={backgroundActivityDialogOpen && isEnvironmentScope}
                onOpenChange={setBackgroundActivityDialogOpen}
              />
            </>
          }
        />
      </SettingsSection>

      <SettingsSection id="beta" title="Beta">
        <SettingsRow
          {...searchableSetting("workflows-beta")}
          description="Draw a team of agents, then run it from a chat or the Workflows page. Saved on this server."
          control={
            <Switch
              mixed={mixedWorkflowsBeta}
              checked={mixedWorkflowsBeta ? false : settings.workflowsBeta}
              disabled={
                !canWriteSettings ||
                (scope.kind !== "environment" && scope.kind !== "all") ||
                !target
              }
              onCheckedChange={(checked) => updateSettings({ workflowsBeta: Boolean(checked) })}
              aria-label="Workflows"
            />
          }
        />
      </SettingsSection>

      <SettingsSection id="about" title="About">
        {isElectron || HOSTED_APP_CHANNEL ? (
          <AboutVersionSection />
        ) : (
          <SettingsRow
            id={searchableSetting("app-version").id}
            title={<AboutVersionTitle />}
            description="Current version of the application."
          />
        )}
        <SettingsRow
          {...searchableSetting("diagnostics")}
          description={
            isEnvironmentScope
              ? "Inspect processes, resource use, and logs on this computer."
              : "Inspect processes, resource use, and logs on one computer at a time."
          }
          control={
            <Button
              render={
                <Link to="/settings/diagnostics" search={{ machine: environmentId ?? undefined }} />
              }
              size="sm"
              variant="outline"
            >
              View diagnostics
            </Button>
          }
        />
        <SettingsRow
          {...searchableSetting("open-source-licenses")}
          description="Notices for dependencies, assets, and optional tools used by SSHCode."
          control={
            <Button
              render={<Link to="/settings/open-source-licenses" />}
              size="sm"
              variant="outline"
            >
              View licenses
            </Button>
          }
        />
      </SettingsSection>

      <LegacyFeaturesSection />
    </SettingsPageContainer>
  );
}

/** How chats look and behave day to day: sidebar, composer, replies, diffs, alerts and cleanup. */
export function ChatsSettingsPanel() {
  const modifierLabel = isMacPlatform(navigator.platform) ? "⌘" : "Ctrl";
  const sendShortcutOptions = [
    { value: "enter", label: "Enter" },
    { value: "mod-enter-multiline", label: `${modifierLabel} + Enter for multiline prompts` },
    { value: "mod-enter", label: `${modifierLabel} + Enter always` },
  ] as const;
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const { connectedEnvironments } = useSettingsScope();
  const mixedResponseStreamingMode = useScopedSettingsMixed(["responseStreamingMode"]);
  const mixedAutoSettleDays = useScopedSettingsMixed(["sidebarAutoSettleAfterDays"]);
  const lastEnabledProjectGroupingMode = useRef<SidebarProjectGroupingMode>(
    readLastEnabledProjectGroupingMode(),
  );
  const supportsAutoSettlement =
    connectedEnvironments.length > 0 &&
    connectedEnvironments.every(
      (target) => target.serverConfig?.environment.capabilities.threadAutoSettlement === true,
    );
  const supportsAutoSettlementScope = connectedEnvironments.every(
    (target) => target.serverConfig?.environment.capabilities.threadAutoSettlementScope === true,
  );

  return (
    <SettingsPageContainer>
      <SettingsSection id="chats-sidebar" title="Sidebar">
        <SettingsRow
          {...searchableSetting("project-grouping")}
          description="Show the same repository on several computers as one project."
          resetAction={
            settings.sidebarProjectGroupingMode !==
            DEFAULT_UNIFIED_SETTINGS.sidebarProjectGroupingMode ? (
              <SettingResetButton
                label="project grouping"
                onClick={() =>
                  updateSettings({
                    sidebarProjectGroupingMode: DEFAULT_UNIFIED_SETTINGS.sidebarProjectGroupingMode,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={isProjectGroupingEnabled(settings.sidebarProjectGroupingMode)}
              onCheckedChange={(checked) => {
                if (!checked && settings.sidebarProjectGroupingMode !== "separate") {
                  lastEnabledProjectGroupingMode.current = settings.sidebarProjectGroupingMode;
                  rememberEnabledProjectGroupingMode(settings.sidebarProjectGroupingMode);
                }
                updateSettings({
                  sidebarProjectGroupingMode: projectGroupingModeFromToggle(
                    checked,
                    lastEnabledProjectGroupingMode.current,
                  ),
                });
              }}
              aria-label="Project grouping"
            />
          }
        />
        <SettingsRow
          {...searchableSetting("project-order")}
          description="Sort projects in the sidebar, project picker, and command palette."
          resetAction={
            settings.sidebarProjectSortOrder !==
            DEFAULT_UNIFIED_SETTINGS.sidebarProjectSortOrder ? (
              <SettingResetButton
                label="project order"
                onClick={() =>
                  updateSettings({
                    sidebarProjectSortOrder: DEFAULT_UNIFIED_SETTINGS.sidebarProjectSortOrder,
                  })
                }
              />
            ) : null
          }
          control={
            <Select
              value={settings.sidebarProjectSortOrder}
              onValueChange={(value) => {
                if (isSidebarProjectSortOrder(value)) {
                  updateSettings({ sidebarProjectSortOrder: value });
                }
              }}
            >
              <SelectTrigger size="sm" className="w-full sm:w-44" aria-label="Project order">
                <SelectValue>
                  {SIDEBAR_PROJECT_SORT_ORDER_LABELS[settings.sidebarProjectSortOrder]}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {SidebarProjectSortOrder.literals.map((sortOrder) => (
                  <SelectItem hideIndicator key={sortOrder} value={sortOrder}>
                    {SIDEBAR_PROJECT_SORT_ORDER_LABELS[sortOrder]}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          }
        />
        <SessionBoxesSettingRow />
        <ChatRowDetailsSettingRow />
        <ChatListTabsSettingRow />
        <UsageRingsSettingRow />
        <SettingsRow
          {...searchableSetting("working-shelf")}
          description="Fold working chats into a Working section. They return to the top when they need you."
          resetAction={
            settings.sidebarWorkingShelfEnabled !==
            DEFAULT_UNIFIED_SETTINGS.sidebarWorkingShelfEnabled ? (
              <SettingResetButton
                label="working section"
                onClick={() =>
                  updateSettings({
                    sidebarWorkingShelfEnabled: DEFAULT_UNIFIED_SETTINGS.sidebarWorkingShelfEnabled,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.sidebarWorkingShelfEnabled}
              onCheckedChange={(checked) =>
                updateSettings({ sidebarWorkingShelfEnabled: Boolean(checked) })
              }
              aria-label="Working section (beta)"
            />
          }
        />
        <OverviewSettingsRow />
      </SettingsSection>

      <SettingsSection id="chats-composer" title="Composer">
        <SettingsRow
          {...searchableSetting("send-shortcut")}
          description="Choose when Enter sends a prompt or inserts a new line."
          resetAction={
            settings.sendShortcut !== DEFAULT_UNIFIED_SETTINGS.sendShortcut ? (
              <SettingResetButton
                label="send shortcut"
                onClick={() =>
                  updateSettings({ sendShortcut: DEFAULT_UNIFIED_SETTINGS.sendShortcut })
                }
              />
            ) : null
          }
          control={
            <Select
              value={settings.sendShortcut}
              onValueChange={(value) => {
                const option = sendShortcutOptions.find((option) => option.value === value);
                if (option) updateSettings({ sendShortcut: option.value });
              }}
            >
              <SelectTrigger size="sm" className="w-full sm:w-44" aria-label="Send shortcut">
                <SelectValue>
                  {
                    sendShortcutOptions.find((option) => option.value === settings.sendShortcut)
                      ?.label
                  }
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {sendShortcutOptions.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    <span className="flex items-center justify-between gap-4">
                      {option.label}
                      {settings.sendShortcut === option.value && <CheckIcon aria-hidden="true" />}
                    </span>
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          }
        />
        <SettingsRow
          {...searchableSetting("composer-autocorrect")}
          description="Fixes misspelled words as you type. The spelling model runs on this device, after one download of about 230 MB from Hugging Face. Only letters change, never capitals or punctuation. Press Backspace right after a fix, or click the word, to undo it."
          resetAction={
            settings.composerAutocorrectEnabled !==
            DEFAULT_UNIFIED_SETTINGS.composerAutocorrectEnabled ? (
              <SettingResetButton
                label="fix typos as you type"
                onClick={() =>
                  updateSettings({
                    composerAutocorrectEnabled: DEFAULT_UNIFIED_SETTINGS.composerAutocorrectEnabled,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.composerAutocorrectEnabled}
              onCheckedChange={(checked) =>
                updateSettings({ composerAutocorrectEnabled: Boolean(checked) })
              }
              aria-label="Fix typos as you type"
            />
          }
        />
        <SettingsRow
          {...searchableSetting("follow-up-behavior")}
          description={
            "Steer follows the agent’s native timing and queues when unavailable. Queue waits for the turn to finish. Your phone and computers share this choice. " +
            (settings.sendShortcut === "mod-enter-multiline"
              ? `Press ${modifierLabel} + Enter for single-line prompts or ${modifierLabel} + Shift + Enter for multiline prompts to do the opposite for one message.`
              : `Press ${modifierLabel}${settings.sendShortcut === "mod-enter" ? " + Shift" : ""} + Enter to do the opposite for one message.`)
          }
          resetAction={
            settings.followUpBehavior !== DEFAULT_UNIFIED_SETTINGS.followUpBehavior ? (
              <SettingResetButton
                label="follow-up messages"
                onClick={() =>
                  updateSettings({
                    followUpBehavior: DEFAULT_UNIFIED_SETTINGS.followUpBehavior,
                  })
                }
              />
            ) : null
          }
          control={
            <Select
              value={settings.followUpBehavior}
              onValueChange={(value) => {
                if (value === "queue" || value === "steer") {
                  updateSettings({ followUpBehavior: value });
                }
              }}
            >
              <SelectTrigger size="sm" className="w-full sm:w-44" aria-label="Follow-up messages">
                <SelectValue>
                  {settings.followUpBehavior === "queue" ? "Queue" : "Steer"}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem value="steer">Steer</SelectItem>
                <SelectItem value="queue">Queue</SelectItem>
              </SelectPopup>
            </Select>
          }
        />
        <SettingsAdvanced
          label="Advanced composer settings"
          summary="Formatting, scrolling, context, and slash commands"
          targetIds={[
            "composer-rich-text",
            "composer-collapse",
            "composer-context",
            "shared-panel-width",
            "skills-in-slash-menu",
          ]}
        >
          <SettingsRow
            {...searchableSetting("composer-rich-text")}
            description="Show formatted Markdown as you type."
            resetAction={
              settings.composerRichTextEnabled !==
              DEFAULT_UNIFIED_SETTINGS.composerRichTextEnabled ? (
                <SettingResetButton
                  label="rich text composer"
                  onClick={() =>
                    updateSettings({
                      composerRichTextEnabled: DEFAULT_UNIFIED_SETTINGS.composerRichTextEnabled,
                    })
                  }
                />
              ) : null
            }
            control={
              <Switch
                checked={settings.composerRichTextEnabled}
                onCheckedChange={(checked) =>
                  updateSettings({ composerRichTextEnabled: Boolean(checked) })
                }
                aria-label="Rich text composer"
              />
            }
          />
          <SettingsRow
            {...searchableSetting("composer-collapse")}
            description="Shrink the composer to one line while you scroll a chat. Focus it or start typing to expand it."
            resetAction={
              settings.composerCollapseOnScroll !==
              DEFAULT_UNIFIED_SETTINGS.composerCollapseOnScroll ? (
                <SettingResetButton
                  label="collapse composer on scroll"
                  onClick={() =>
                    updateSettings({
                      composerCollapseOnScroll: DEFAULT_UNIFIED_SETTINGS.composerCollapseOnScroll,
                    })
                  }
                />
              ) : null
            }
            control={
              <Switch
                checked={settings.composerCollapseOnScroll}
                onCheckedChange={(checked) =>
                  updateSettings({ composerCollapseOnScroll: Boolean(checked) })
                }
                aria-label="Collapse composer on scroll"
              />
            }
          />
          <SettingsRow
            {...searchableSetting("composer-context")}
            description="Keep branch and worktree controls below the composer after a chat starts."
            resetAction={
              settings.persistComposerContextStrip !==
              DEFAULT_UNIFIED_SETTINGS.persistComposerContextStrip ? (
                <SettingResetButton
                  label="composer context"
                  onClick={() =>
                    updateSettings({
                      persistComposerContextStrip:
                        DEFAULT_UNIFIED_SETTINGS.persistComposerContextStrip,
                    })
                  }
                />
              ) : null
            }
            control={
              <Switch
                checked={settings.persistComposerContextStrip}
                onCheckedChange={(checked) =>
                  updateSettings({ persistComposerContextStrip: Boolean(checked) })
                }
                aria-label="Keep composer context visible in active chats"
              />
            }
          />
          <SettingsRow
            {...searchableSetting("shared-panel-width")}
            description="Use one right panel width across all chats instead of remembering each chat separately."
            resetAction={
              settings.sharedPanelWidth !== DEFAULT_UNIFIED_SETTINGS.sharedPanelWidth ? (
                <SettingResetButton
                  label="shared panel width"
                  onClick={() =>
                    updateSettings({
                      sharedPanelWidth: DEFAULT_UNIFIED_SETTINGS.sharedPanelWidth,
                    })
                  }
                />
              ) : null
            }
            control={
              <Switch
                checked={settings.sharedPanelWidth}
                onCheckedChange={(checked) =>
                  updateSettings({ sharedPanelWidth: Boolean(checked) })
                }
                aria-label="Share right panel width across all chats"
              />
            }
          />
          <SettingsRow
            {...searchableSetting("skills-in-slash-menu")}
            description="Also include skills in the / command menu. Skills always appear when you type $."
            resetAction={
              settings.showSkillsInSlashMenu !== DEFAULT_UNIFIED_SETTINGS.showSkillsInSlashMenu ? (
                <SettingResetButton
                  label="skills in slash menu"
                  onClick={() =>
                    updateSettings({
                      showSkillsInSlashMenu: DEFAULT_UNIFIED_SETTINGS.showSkillsInSlashMenu,
                    })
                  }
                />
              ) : null
            }
            control={
              <Switch
                checked={settings.showSkillsInSlashMenu}
                onCheckedChange={(checked) =>
                  updateSettings({ showSkillsInSlashMenu: Boolean(checked) })
                }
                aria-label="Show skills in slash menu"
              />
            }
          />
        </SettingsAdvanced>
      </SettingsSection>

      <SettingsSection id="chats-replies" title="Replies">
        <SettingsRow
          serverScoped
          settingKeys={["responseStreamingMode"]}
          {...searchableSetting("response-streaming")}
          description={
            mixedResponseStreamingMode
              ? "The selected targets use different streaming modes."
              : RESPONSE_STREAMING_MODE_DESCRIPTIONS[settings.responseStreamingMode]
          }
          resetAction={
            settings.responseStreamingMode !== DEFAULT_UNIFIED_SETTINGS.responseStreamingMode ? (
              <SettingResetButton
                label="response streaming"
                onClick={() =>
                  updateSettings({
                    responseStreamingMode: DEFAULT_UNIFIED_SETTINGS.responseStreamingMode,
                  })
                }
              />
            ) : null
          }
          control={
            <Select
              value={mixedResponseStreamingMode ? null : settings.responseStreamingMode}
              onValueChange={(value) => {
                if (value === "turn" || value === "paragraph") {
                  updateSettings({ responseStreamingMode: value });
                }
              }}
            >
              <SelectTrigger size="sm" className="w-full sm:w-56" aria-label="Response streaming">
                <SelectValue>
                  {(value: ResponseStreamingMode | null) =>
                    value === null ? "Mixed" : RESPONSE_STREAMING_MODE_LABELS[value]
                  }
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem hideIndicator value="turn">
                  {RESPONSE_STREAMING_MODE_LABELS.turn}
                </SelectItem>
                <SelectItem hideIndicator value="paragraph">
                  {RESPONSE_STREAMING_MODE_LABELS.paragraph}
                </SelectItem>
              </SelectPopup>
            </Select>
          }
        />
        <SettingsRow
          {...searchableSetting("time-format")}
          description="System default follows your browser or OS clock preference."
          resetAction={
            settings.timestampFormat !== DEFAULT_UNIFIED_SETTINGS.timestampFormat ? (
              <SettingResetButton
                label="time format"
                onClick={() =>
                  updateSettings({
                    timestampFormat: DEFAULT_UNIFIED_SETTINGS.timestampFormat,
                  })
                }
              />
            ) : null
          }
          control={
            <Select
              value={settings.timestampFormat}
              onValueChange={(value) => {
                if (value === "locale" || value === "12-hour" || value === "24-hour") {
                  updateSettings({ timestampFormat: value });
                }
              }}
            >
              <SelectTrigger size="sm" className="w-full sm:w-40" aria-label="Timestamp format">
                <SelectValue>{TIMESTAMP_FORMAT_LABELS[settings.timestampFormat]}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem hideIndicator value="locale">
                  {TIMESTAMP_FORMAT_LABELS.locale}
                </SelectItem>
                <SelectItem hideIndicator value="12-hour">
                  {TIMESTAMP_FORMAT_LABELS["12-hour"]}
                </SelectItem>
                <SelectItem hideIndicator value="24-hour">
                  {TIMESTAMP_FORMAT_LABELS["24-hour"]}
                </SelectItem>
              </SelectPopup>
            </Select>
          }
        />
        <SettingsRow
          {...searchableSetting("proactive-panels")}
          description="Open linked pull requests first. Otherwise, open Changes for edits to at least 3 files or 50 lines."
          resetAction={
            settings.proactivePanelsEnabled !== DEFAULT_UNIFIED_SETTINGS.proactivePanelsEnabled ? (
              <SettingResetButton
                label="proactive panels"
                onClick={() =>
                  updateSettings({
                    proactivePanelsEnabled: DEFAULT_UNIFIED_SETTINGS.proactivePanelsEnabled,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.proactivePanelsEnabled}
              onCheckedChange={(checked) =>
                updateSettings({ proactivePanelsEnabled: Boolean(checked) })
              }
              aria-label="Proactive panels"
            />
          }
        />
      </SettingsSection>

      <SettingsSection id="chats-diffs" title="Diffs">
        <SettingsRow
          {...searchableSetting("diff-layout")}
          description="Show diffs stacked or side by side. The toggle in the diff toolbar changes this too."
          resetAction={
            settings.diffLayout !== DEFAULT_UNIFIED_SETTINGS.diffLayout ? (
              <SettingResetButton
                label="diff layout"
                onClick={() => updateSettings({ diffLayout: DEFAULT_UNIFIED_SETTINGS.diffLayout })}
              />
            ) : null
          }
          control={
            <Select
              value={settings.diffLayout}
              onValueChange={(value) => {
                if (value === "stacked" || value === "split") {
                  updateSettings({ diffLayout: value });
                }
              }}
            >
              <SelectTrigger size="sm" className="w-full sm:w-40" aria-label="Diff layout">
                <SelectValue>{DIFF_LAYOUT_LABELS[settings.diffLayout]}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem hideIndicator value="stacked">
                  {DIFF_LAYOUT_LABELS.stacked}
                </SelectItem>
                <SelectItem hideIndicator value="split">
                  {DIFF_LAYOUT_LABELS.split}
                </SelectItem>
              </SelectPopup>
            </Select>
          }
        />
        <SettingsRow
          {...searchableSetting("default-diff-file-state")}
          description="Start with files expanded or collapsed when opening diffs or a pull request's Code tab. Collapsed still opens small files."
          resetAction={
            settings.diffFilesCollapsed !== DEFAULT_UNIFIED_SETTINGS.diffFilesCollapsed ? (
              <SettingResetButton
                label="diff files"
                onClick={() =>
                  updateSettings({
                    diffFilesCollapsed: DEFAULT_UNIFIED_SETTINGS.diffFilesCollapsed,
                  })
                }
              />
            ) : null
          }
          control={
            <Select
              value={settings.diffFilesCollapsed ? "collapsed" : "expanded"}
              onValueChange={(value) => {
                if (value === "expanded" || value === "collapsed") {
                  updateSettings({ diffFilesCollapsed: value === "collapsed" });
                }
              }}
            >
              <SelectTrigger size="sm" className="w-full sm:w-40" aria-label="Diff files">
                <SelectValue>{settings.diffFilesCollapsed ? "Collapsed" : "Expanded"}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem hideIndicator value="expanded">
                  Expanded
                </SelectItem>
                <SelectItem hideIndicator value="collapsed">
                  Collapsed
                </SelectItem>
              </SelectPopup>
            </Select>
          }
        />
        <SettingsRow
          {...searchableSetting("hide-whitespace-changes")}
          description="Set whether the diff panel ignores whitespace-only edits by default."
          resetAction={
            settings.diffIgnoreWhitespace !== DEFAULT_UNIFIED_SETTINGS.diffIgnoreWhitespace ? (
              <SettingResetButton
                label="diff whitespace changes"
                onClick={() =>
                  updateSettings({
                    diffIgnoreWhitespace: DEFAULT_UNIFIED_SETTINGS.diffIgnoreWhitespace,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.diffIgnoreWhitespace}
              onCheckedChange={(checked) =>
                updateSettings({ diffIgnoreWhitespace: Boolean(checked) })
              }
              aria-label="Hide whitespace changes by default"
            />
          }
        />
        <SettingsRow
          {...searchableSetting("diff-color-scheme")}
          description="Choose colors for additions and deletions, including change counts."
          resetAction={
            settings.diffColorScheme !== DEFAULT_UNIFIED_SETTINGS.diffColorScheme ? (
              <SettingResetButton
                label="diff colors"
                onClick={() =>
                  updateSettings({ diffColorScheme: DEFAULT_UNIFIED_SETTINGS.diffColorScheme })
                }
              />
            ) : null
          }
          control={
            <div className="w-full sm:w-40">
              <Select
                value={settings.diffColorScheme}
                onValueChange={(value) => {
                  if (value === "red-green" || value === "blue-orange")
                    updateSettings({ diffColorScheme: value });
                }}
              >
                <SelectTrigger size="sm" className="w-full min-w-0" aria-label="Diff colors">
                  <span
                    aria-hidden="true"
                    className={
                      settings.diffColorScheme === "blue-orange"
                        ? "flex shrink-0 flex-row-reverse gap-1"
                        : "flex shrink-0 gap-1"
                    }
                  >
                    <span className="size-2 rounded-full bg-diff-deletion" />
                    <span className="size-2 rounded-full bg-diff-addition" />
                  </span>
                  <SelectValue>
                    {settings.diffColorScheme === "blue-orange" ? "Blue & orange" : "Red & green"}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  <SelectItem value="red-green">Red & green (default)</SelectItem>
                  <SelectItem value="blue-orange">Blue & orange</SelectItem>
                </SelectPopup>
              </Select>
            </div>
          }
        />
      </SettingsSection>

      <SettingsSection id="chats-notifications" title="Notifications">
        <NotificationSettings />
        <SettingsRow
          {...searchableSetting("in-app-notifications")}
          description="Show a toast when another chat finishes, fails, or needs you while this app is focused."
          control={
            <Switch
              checked={settings.inAppNotificationsEnabled}
              onCheckedChange={(checked) => updateSettings({ inAppNotificationsEnabled: checked })}
              aria-label="In-app notifications"
            />
          }
        />
        {isElectron && isMacPlatform(navigator.platform) ? (
          <SettingsRow
            {...searchableSetting("menu-bar-status")}
            description="Keep a small item in the Mac menu bar: the number of chats that need you, and a menu of those chats, the chats still working and your usage limits."
            control={
              <Switch
                checked={settings.menuBarStatusEnabled}
                onCheckedChange={(checked) =>
                  updateSettings({ menuBarStatusEnabled: Boolean(checked) })
                }
                aria-label="Menu bar status"
              />
            }
          />
        ) : null}
      </SettingsSection>

      <SettingsSection id="chats-usage-limits" title="Usage limits">
        <SettingsRow
          serverScoped
          {...searchableSetting("auto-resume-limited-threads")}
          description="Resume chats stopped by a usage limit at the reset time, or by a sign-out if the account works again within a day. Each chat can cancel its own."
          settingKeys={["autoResumeLimitedThreads"]}
          control={
            <ScopedSwitch
              settingKeys={["autoResumeLimitedThreads"]}
              checked={settings.autoResumeLimitedThreads}
              onCheckedChange={(checked) =>
                updateSettings({ autoResumeLimitedThreads: Boolean(checked) })
              }
              aria-label="Continue stopped chats"
            />
          }
        />
        <SettingsRow
          serverScoped
          {...searchableSetting("snooze-limited-threads")}
          description="Snooze chats stopped by a usage limit until the reset time."
          settingKeys={["snoozeLimitedThreads"]}
          control={
            <ScopedSwitch
              settingKeys={["snoozeLimitedThreads"]}
              checked={settings.snoozeLimitedThreads}
              onCheckedChange={(checked) =>
                updateSettings({ snoozeLimitedThreads: Boolean(checked) })
              }
              aria-label="Snooze limited chats"
            />
          }
        />
      </SettingsSection>

      {supportsAutoSettlement ? (
        <SettingsSection id="auto-settle" title="Auto-settle">
          <>
            <SettingsRow
              serverScoped
              settingKeys={["sidebarAutoSettleOnMerge"]}
              {...searchableSetting("auto-settle-merged-threads")}
              description="Settle a chat when its pull request merges. Closed pull requests always settle."
              resetAction={
                settings.sidebarAutoSettleOnMerge !==
                DEFAULT_UNIFIED_SETTINGS.sidebarAutoSettleOnMerge ? (
                  <SettingResetButton
                    label="auto-settle on merge"
                    onClick={() =>
                      updateSettings({
                        sidebarAutoSettleOnMerge: DEFAULT_UNIFIED_SETTINGS.sidebarAutoSettleOnMerge,
                      })
                    }
                  />
                ) : null
              }
              control={
                <ScopedSwitch
                  settingKeys={["sidebarAutoSettleOnMerge"]}
                  checked={settings.sidebarAutoSettleOnMerge}
                  onCheckedChange={(checked) =>
                    updateSettings({ sidebarAutoSettleOnMerge: Boolean(checked) })
                  }
                  aria-label="Auto-settle merged chats"
                />
              }
            />

            <SettingsRow
              serverScoped
              settingKeys={["sidebarAutoSettleAfterDays"]}
              {...searchableSetting("auto-settle-inactive-threads")}
              description="Settle chats that have had no activity for a few days."
              resetAction={
                settings.sidebarAutoSettleAfterDays !==
                DEFAULT_UNIFIED_SETTINGS.sidebarAutoSettleAfterDays ? (
                  <SettingResetButton
                    label="auto-settle"
                    onClick={() =>
                      updateSettings({
                        sidebarAutoSettleAfterDays:
                          DEFAULT_UNIFIED_SETTINGS.sidebarAutoSettleAfterDays,
                      })
                    }
                  />
                ) : null
              }
              control={
                <ScopedSwitch
                  settingKeys={["sidebarAutoSettleAfterDays"]}
                  checked={settings.sidebarAutoSettleAfterDays !== null}
                  onCheckedChange={(checked) =>
                    updateSettings({
                      sidebarAutoSettleAfterDays: checked ? AUTO_SETTLE_DEFAULT_DAYS : null,
                    })
                  }
                  aria-label="Auto-settle inactive chats"
                />
              }
            />
            {settings.sidebarAutoSettleAfterDays !== null ? (
              <SettingsRow
                serverScoped
                settingKeys={["sidebarAutoSettleAfterDays"]}
                title={searchableSetting("days-before-auto-settle").title}
                description="New activity un-settles a chat."
                control={
                  <WholeNumberInput
                    label={searchableSetting("days-before-auto-settle").title}
                    value={mixedAutoSettleDays ? null : settings.sidebarAutoSettleAfterDays}
                    min={MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS}
                    max={MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS}
                    className="w-full sm:w-24"
                    onCommit={(days) => updateSettings({ sidebarAutoSettleAfterDays: days })}
                  />
                }
              />
            ) : null}
            {settings.sidebarAutoSettleAfterDays !== null && supportsAutoSettlementScope ? (
              <SettingsRow
                serverScoped
                settingKeys={["sidebarAutoSettleKeepPullRequests"]}
                title={searchableSetting("auto-settle-keep-pull-requests").title}
                description="Inactivity won't settle chats with a pull request. Merge and close still do."
                control={
                  <ScopedSwitch
                    settingKeys={["sidebarAutoSettleKeepPullRequests"]}
                    checked={settings.sidebarAutoSettleKeepPullRequests}
                    onCheckedChange={(checked) =>
                      updateSettings({ sidebarAutoSettleKeepPullRequests: checked })
                    }
                    aria-label="Keep chats with a PR"
                  />
                }
              />
            ) : null}
          </>
        </SettingsSection>
      ) : null}

      <SettingsSection id="confirmations" title="Confirmations">
        <SettingsRow
          {...searchableSetting("unpin-confirmation")}
          description="Ask before unpinning a chat."
          resetAction={
            settings.confirmThreadUnpin !== DEFAULT_UNIFIED_SETTINGS.confirmThreadUnpin ? (
              <SettingResetButton
                label="unpin confirmation"
                onClick={() =>
                  updateSettings({
                    confirmThreadUnpin: DEFAULT_UNIFIED_SETTINGS.confirmThreadUnpin,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.confirmThreadUnpin}
              onCheckedChange={(checked) =>
                updateSettings({ confirmThreadUnpin: Boolean(checked) })
              }
              aria-label="Confirm chat unpinning"
            />
          }
        />

        <SettingsRow
          {...searchableSetting("archive-confirmation")}
          description="Ask for a second click before archiving a chat."
          resetAction={
            settings.confirmThreadArchive !== DEFAULT_UNIFIED_SETTINGS.confirmThreadArchive ? (
              <SettingResetButton
                label="archive confirmation"
                onClick={() =>
                  updateSettings({
                    confirmThreadArchive: DEFAULT_UNIFIED_SETTINGS.confirmThreadArchive,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.confirmThreadArchive}
              onCheckedChange={(checked) =>
                updateSettings({ confirmThreadArchive: Boolean(checked) })
              }
              aria-label="Confirm chat archiving"
            />
          }
        />

        <SettingsRow
          {...searchableSetting("delete-confirmation")}
          description="Ask before deleting a chat and its history."
          resetAction={
            settings.confirmThreadDelete !== DEFAULT_UNIFIED_SETTINGS.confirmThreadDelete ? (
              <SettingResetButton
                label="delete confirmation"
                onClick={() =>
                  updateSettings({
                    confirmThreadDelete: DEFAULT_UNIFIED_SETTINGS.confirmThreadDelete,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.confirmThreadDelete}
              onCheckedChange={(checked) =>
                updateSettings({ confirmThreadDelete: Boolean(checked) })
              }
              aria-label="Confirm chat deletion"
            />
          }
        />

        {isElectron ? (
          <SettingsRow
            {...searchableSetting("quit-confirmation")}
            description="Hold requires keyboard repeat. If it’s off, choose Double press or Direct."
            resetAction={
              settings.confirmQuit !== DEFAULT_UNIFIED_SETTINGS.confirmQuit ? (
                <SettingResetButton
                  label="quit shortcut behavior"
                  onClick={() =>
                    updateSettings({ confirmQuit: DEFAULT_UNIFIED_SETTINGS.confirmQuit })
                  }
                />
              ) : null
            }
            control={
              <Select
                value={settings.confirmQuit}
                onValueChange={(value) => {
                  if (value === "direct" || value === "hold" || value === "double-click") {
                    updateSettings({ confirmQuit: value });
                  }
                }}
              >
                <SelectTrigger
                  size="sm"
                  className="w-full sm:w-40"
                  aria-label="Quit shortcut behavior"
                >
                  <SelectValue>{QUIT_CONFIRMATION_MODE_LABELS[settings.confirmQuit]}</SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  {Object.entries(QUIT_CONFIRMATION_MODE_LABELS).map(([value, label]) => (
                    <SelectItem hideIndicator key={value} value={value}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            }
          />
        ) : null}
      </SettingsSection>
    </SettingsPageContainer>
  );
}

// Keep every title, date and control in the document. Pictures also subscribe to the
// chat's appearance and fetch assets, so start those only as the row approaches.
function ArchivedChatRow({
  eager,
  onContextMenu,
  children,
}: {
  eager: boolean;
  onContextMenu: React.MouseEventHandler<HTMLLIElement>;
  children: (showPictures: boolean) => ReactNode;
}) {
  const [seen, setSeen] = useState(false);
  const showPictures = eager || seen || typeof IntersectionObserver === "undefined";
  const watch = useCallback((row: HTMLLIElement | null) => {
    if (!row) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setSeen(true);
      },
      { root: row.closest("[data-settings-page-scroll]"), rootMargin: "480px 0px" },
    );
    observer.observe(row);
    return () => observer.disconnect();
  }, []);
  return (
    <li
      ref={showPictures ? undefined : watch}
      className="grid grid-cols-[auto_1fr_auto] items-center gap-x-2.5 gap-y-0.5 px-3 py-1.5 hover:bg-accent/40 focus-within:bg-accent/40 sm:px-4 @lg/archive:grid-cols-[auto_1fr_auto_auto]"
      onContextMenu={onContextMenu}
    >
      {children(showPictures)}
    </li>
  );
}

function newestArchiveFirst(left: EnvironmentThreadShell, right: EnvironmentThreadShell) {
  const leftKey = left.archivedAt ?? left.createdAt;
  const rightKey = right.archivedAt ?? right.createdAt;
  return rightKey.localeCompare(leftKey) || right.id.localeCompare(left.id);
}

export function ArchivedThreadsPanel() {
  const nowMs = useNowMinuteMs();
  const { scope } = useSettingsScope();
  const privateLabel = usePrivacyLabel();
  const { unarchiveThread, confirmAndDeleteThread } = useThreadActions();
  const [searchQuery, setSearchQuery] = useState("");
  const [newest, setNewest] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const backToTop = () => {
    const page = searchInputRef.current?.closest<HTMLElement>("[data-settings-page-scroll]");
    if (page) page.scrollTop = 0;
  };
  const search = (query: string) => {
    setSearchQuery(query);
    backToTop();
  };
  const {
    snapshots: archivedSnapshots,
    failedEnvironmentIds: failedArchiveEnvironmentIds,
    isLoading: isLoadingArchive,
    refresh: refreshArchivedThreads,
  } = useArchivedThreadSnapshots(scope.environmentIds);
  const { environments } = useEnvironments();
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  // Archived rows carry the agent's logo and the chat's picture, as in the sidebar.
  const providerEntriesByEnvironment = useMemo(
    () =>
      deriveProviderEntriesByEnvironment(
        [...serverConfigs].map(
          ([environmentId, config]) => [environmentId, config.providers, config.settings] as const,
        ),
      ),
    [serverConfigs],
  );
  // A computer that is asleep or out of reach is not an error: it gets one quiet line.
  const archiveNotice = useMemo(
    () =>
      archiveLoadNotice({
        failedEnvironmentIds: failedArchiveEnvironmentIds,
        connectedEnvironmentIds: new Set(
          environments
            .filter((environment) => environment.connection.phase === "connected")
            .map((environment) => environment.environmentId),
        ),
        labels: Object.fromEntries(
          environments.map((environment) => [
            environment.environmentId,
            privateLabel("Computer", environment.environmentId, environment.label),
          ]),
        ),
      }),
    [environments, failedArchiveEnvironmentIds, privateLabel],
  );
  const archiveError = archiveNotice.error;

  const archivedGroups = useMemo(() => {
    const selectedProjectKeys =
      scope.kind === "project" || scope.kind === "checkout"
        ? new Set(scope.members.map((member) => `${member.environmentId}:${member.id}`))
        : null;
    const projectsByEnvironmentAndId = new Map(
      archivedSnapshots.flatMap(({ environmentId, snapshot }) =>
        snapshot.projects
          .filter(
            (project) =>
              selectedProjectKeys === null ||
              selectedProjectKeys.has(`${environmentId}:${project.id}`),
          )
          .map(
            (project) => [`${environmentId}:${project.id}`, { ...project, environmentId }] as const,
          ),
      ),
    );
    const threads = archivedSnapshots.flatMap(({ environmentId, snapshot }) =>
      snapshot.threads.map((thread) => presentThreadShell(environmentId, thread)),
    );

    const archivedProjects = Array.from(projectsByEnvironmentAndId.values());
    const groups: Array<{
      readonly project: {
        readonly id: ProjectId;
        readonly environmentId: EnvironmentId;
        readonly title: string;
        readonly workspaceRoot: string;
        readonly faviconPath?: string | null | undefined;
        readonly projectIcon?: (typeof archivedProjects)[number]["projectIcon"];
        readonly isFallback?: boolean | undefined;
      };
      readonly threads: Array<(typeof threads)[number]>;
    }> = [];
    for (const project of archivedProjects) {
      const projectThreads: Array<(typeof threads)[number]> = [];
      for (const thread of threads) {
        if (thread.projectId === project.id && thread.environmentId === project.environmentId) {
          projectThreads.push(thread);
        }
      }
      if (projectThreads.length > 0) {
        groups.push({
          project,
          threads: projectThreads.sort(newestArchiveFirst),
        });
      }
    }
    // Keep archived chats whose project row is gone visible so users can still open, unarchive, or delete them.
    if (selectedProjectKeys === null) {
      const orphanedByEnvironment = new Map<EnvironmentId, Array<(typeof threads)[number]>>();
      for (const thread of threads) {
        if (projectsByEnvironmentAndId.has(`${thread.environmentId}:${thread.projectId}`)) {
          continue;
        }
        const bucket = orphanedByEnvironment.get(thread.environmentId) ?? [];
        bucket.push(thread);
        orphanedByEnvironment.set(thread.environmentId, bucket);
      }
      for (const [environmentId, orphanedThreads] of orphanedByEnvironment) {
        groups.push({
          project: {
            id: ProjectId.make(`__removed_project__:${environmentId}`),
            environmentId,
            title: "Removed project",
            workspaceRoot: "",
            isFallback: true,
          },
          threads: orphanedThreads.sort(newestArchiveFirst),
        });
      }
    }
    return groups;
  }, [archivedSnapshots, scope]);

  const environmentLabels = useMemo(
    () =>
      new Map(environments.map((environment) => [environment.environmentId, environment.label])),
    [environments],
  );
  const hasSearchQuery = searchQuery.trim().length > 0;
  // The same project can be on two computers, and only one of them holds the chat.
  const severalComputers =
    new Set(archivedGroups.map(({ project }) => project.environmentId)).size > 1;
  const sections = useMemo(() => {
    // Keep the folder visible even when the search leaves only one of two namesakes.
    const names = new Map<string, number>();
    for (const { project } of archivedGroups) {
      const key = `${project.environmentId}:${project.title}`;
      names.set(key, (names.get(key) ?? 0) + 1);
    }
    const projectTitle = (
      project: (typeof archivedGroups)[number]["project"],
      withComputer: boolean,
    ) => {
      const namesakes = names.get(`${project.environmentId}:${project.title}`) ?? 0;
      return [
        project.isFallback ? project.title : privateLabel("Project", project.id, project.title),
        namesakes > 1 && project.workspaceRoot
          ? privateLabel("Folder", project.workspaceRoot, project.workspaceRoot)
          : null,
        withComputer
          ? privateLabel(
              "Computer",
              project.environmentId,
              environmentLabels.get(project.environmentId) ?? "",
            )
          : null,
      ]
        .filter(Boolean)
        .join(" · ");
    };
    const filtered = filterArchivedThreadGroups(archivedGroups, searchQuery, environmentLabels, {
      project: (project) => projectTitle(project, true),
      thread: (thread) => privateLabel("Chat", thread.id, thread.title),
    });
    const groups = filtered.map(({ project, threads }) => {
      const title = projectTitle(project, severalComputers);
      return { project, title, rows: threads.map((thread) => ({ thread, projectLabel: title })) };
    });
    if (!newest || archivedGroups.length < 2 || groups.length === 0) return groups;
    const rows = groups.flatMap((group) => group.rows);
    rows.sort((a, b) => newestArchiveFirst(a.thread, b.thread));
    return [{ project: null, title: "Newest archived chats", rows }];
  }, [archivedGroups, searchQuery, newest, severalComputers, privateLabel, environmentLabels]);
  const firstRows = useMemo(
    () => new Set(sections.flatMap(({ rows }) => rows.map(({ thread }) => thread)).slice(0, 24)),
    [sections],
  );
  const totalArchivedCount = useMemo(
    () => archivedGroups.reduce((count, group) => count + group.threads.length, 0),
    [archivedGroups],
  );

  const unavailable =
    !isLoadingArchive &&
    archivedGroups.length === 0 &&
    (archiveError !== null || (archiveNotice.offline !== null && archivedSnapshots.length === 0));

  const deleteArchivedThread = useCallback(
    async (threadRef: ScopedThreadRef, thread: EnvironmentThreadShell) => {
      const result = await confirmAndDeleteThread(threadRef, thread.title, thread);
      if (result._tag === "Success") {
        refreshArchivedThreads();
      } else if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not delete chat",
            description: error instanceof Error ? error.message : "An error occurred.",
          }),
        );
      }
    },
    [confirmAndDeleteThread, refreshArchivedThreads],
  );

  const handleArchivedThreadContextMenu = useCallback(
    async (
      threadRef: ScopedThreadRef,
      position: { x: number; y: number },
      canUnarchive: boolean,
      thread: EnvironmentThreadShell,
    ) => {
      const api = readLocalApi();
      if (!api) return;
      const clicked = await api.contextMenu.show(
        [
          ...(canUnarchive ? [{ id: "unarchive", label: "Unarchive" }] : []),
          { id: "delete", label: "Delete", destructive: true },
        ],
        position,
      );

      if (clicked === "unarchive") {
        const result = await unarchiveThread(threadRef, { expectedArchivedAt: thread.archivedAt });
        if (result._tag === "Success") {
          refreshArchivedThreads();
        } else if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Could not unarchive chat",
              description: error instanceof Error ? error.message : "An error occurred.",
            }),
          );
        }
        return;
      }

      if (clicked === "delete") await deleteArchivedThread(threadRef, thread);
    },
    [deleteArchivedThread, refreshArchivedThreads, unarchiveThread],
  );

  return (
    <SettingsPageContainer className="gap-4">
      {totalArchivedCount > 0 || hasSearchQuery ? (
        <div className="sticky top-0 z-10 -mt-4 -mb-2 flex flex-wrap items-center gap-2 bg-background px-3 pt-6 pb-2 sm:px-4">
          <div className="min-w-0 flex-[1_1_12rem]">
            <InputGroup>
              <InputGroupAddon align="inline-start">
                <SearchIcon aria-hidden className="size-4 text-muted-foreground" />
              </InputGroupAddon>
              <InputGroupInput
                ref={searchInputRef}
                type="search"
                value={searchQuery}
                onChange={(event) => search(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && searchQuery.length > 0) {
                    event.preventDefault();
                    search("");
                  }
                }}
                placeholder="Search archived chats"
                aria-label="Search archived chats"
              />
              {searchQuery.length > 0 ? (
                <InputGroupAddon align="inline-end">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label="Clear search"
                    onClick={() => {
                      search("");
                      searchInputRef.current?.focus();
                    }}
                  >
                    <XIcon className="size-3.5" />
                  </Button>
                </InputGroupAddon>
              ) : null}
            </InputGroup>
          </div>
          {archivedGroups.length > 1 ? (
            <ToggleGroup
              aria-label="Archived chat order"
              value={[newest ? "newest" : "project"]}
              onValueChange={([order]) => {
                if (!order) return;
                setNewest(order === "newest");
                backToTop();
              }}
            >
              <Toggle value="project">By project</Toggle>
              <Toggle value="newest">Newest</Toggle>
            </ToggleGroup>
          ) : null}
        </div>
      ) : null}
      {archiveError || archiveNotice.offline ? (
        <SettingsSearchTarget
          id={unavailable ? searchableSetting("archive").id : undefined}
          className="space-y-2 px-3 text-xs sm:px-4"
        >
          {archiveError ? (
            <div className="flex flex-wrap items-center gap-2">
              <p role="alert" className="text-destructive">
                {archiveError}
              </p>
              <Button type="button" variant="outline" size="xs" onClick={refreshArchivedThreads}>
                Try again
              </Button>
            </div>
          ) : null}
          {archiveNotice.offline ? (
            <p className="text-muted-foreground">{archiveNotice.offline}</p>
          ) : null}
        </SettingsSearchTarget>
      ) : null}
      {sections.length === 0 && !unavailable ? (
        <SettingsSection
          id={isLoadingArchive ? undefined : searchableSetting("archive").id}
          title={searchableSetting("archive").title}
          hideTitle
          variant="plain"
        >
          <ListState
            loading={isLoadingArchive}
            title={
              isLoadingArchive
                ? "Loading archived chats…"
                : hasSearchQuery
                  ? "No matching archived chats"
                  : archiveNotice.offline
                    ? "No archived chats on connected computers"
                    : "No archived chats"
            }
            description={
              isLoadingArchive
                ? "Checking connected computers."
                : hasSearchQuery
                  ? "Try a different title, project, path, or computer name."
                  : "You can restore chats here after you archive them."
            }
          >
            {hasSearchQuery ? (
              <Button type="button" variant="outline" size="xs" onClick={() => search("")}>
                Clear search
              </Button>
            ) : null}
          </ListState>
        </SettingsSection>
      ) : (
        sections.map(({ project, title, rows }, index) => (
          <SettingsSection
            key={project ? `${project.environmentId}:${project.id}` : "newest"}
            id={index === 0 ? searchableSetting("archive").id : undefined}
            title={title}
            icon={!project || project.isFallback ? undefined : <ProjectFavicon project={project} />}
            variant="plain"
            headerAction={
              <span className="text-xs text-muted-foreground tabular-nums">{rows.length}</span>
            }
          >
            <ul className="@container/archive isolate divide-y divide-border/60 border-t border-border/60 **:scroll-mt-20">
              {rows.map(({ thread, projectLabel }) => (
                <ArchivedChatRow
                  key={`${thread.environmentId}:${thread.id}`}
                  eager={firstRows.has(thread)}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    void (async () => {
                      const result = await settlePromise(() =>
                        handleArchivedThreadContextMenu(
                          scopeThreadRef(thread.environmentId, thread.id),
                          {
                            x: event.clientX,
                            y: event.clientY,
                          },
                          thread.source.movedTo === undefined,
                          thread,
                        ),
                      );
                      if (result._tag === "Failure") {
                        const error = squashAtomCommandFailure(result);
                        toastManager.add(
                          stackedThreadToast({
                            type: "error",
                            title: "Could not change this archived chat",
                            description:
                              error instanceof Error ? error.message : "An error occurred.",
                          }),
                        );
                      }
                    })();
                  }}
                >
                  {(showPictures) => (
                    <>
                      <span className="row-span-2 self-start @lg/archive:self-center">
                        {showPictures ? (
                          <ChatRowPictureOf thread={thread} now={nowMs} size={22} />
                        ) : null}
                      </span>
                      <h3 className="min-w-0 text-sm font-medium wrap-anywhere">
                        <Link
                          to="/$environmentId/$threadId"
                          params={{ environmentId: thread.environmentId, threadId: thread.id }}
                          className="outline-none hover:underline focus-visible:underline"
                        >
                          {privateLabel("Chat", thread.id, thread.title)}
                        </Link>
                      </h3>
                      <p className="col-start-2 row-start-2 min-w-0 text-xs wrap-anywhere text-muted-foreground tabular-nums">
                        {!project ? (
                          <>
                            <bdi>{projectLabel}</bdi> ·{" "}
                          </>
                        ) : null}
                        Archived{" "}
                        {formatRelativeTimeLabel(thread.archivedAt ?? thread.createdAt, nowMs)}
                        {" · Created "}
                        {formatRelativeTimeLabel(thread.createdAt, nowMs)}
                      </p>
                      <span className="justify-self-end @lg/archive:row-span-2">
                        {showPictures && providerEntriesByEnvironment.has(thread.environmentId) ? (
                          <ChatAgentLogo
                            thread={thread}
                            providerEntryByInstanceId={providerEntriesByEnvironment.get(
                              thread.environmentId,
                            )!}
                            column
                          />
                        ) : null}
                      </span>
                      <span className="flex items-center gap-1 justify-self-end @lg/archive:row-span-2">
                        {thread.source.movedTo !== undefined ? (
                          <Button
                            variant="ghost"
                            size="xs"
                            render={
                              <Link
                                to="/$environmentId/$threadId"
                                params={{
                                  environmentId: thread.environmentId,
                                  threadId: thread.id,
                                }}
                              />
                            }
                          >
                            Open chat
                          </Button>
                        ) : (
                          <UnarchiveButton
                            unarchive={async () => {
                              const result = await unarchiveThread(
                                scopeThreadRef(thread.environmentId, thread.id),
                                { expectedArchivedAt: thread.archivedAt },
                              );
                              if (result._tag === "Success") {
                                refreshArchivedThreads();
                                return true;
                              }
                              if (!isAtomCommandInterrupted(result)) {
                                const error = squashAtomCommandFailure(result);
                                toastManager.add(
                                  stackedThreadToast({
                                    type: "error",
                                    title: "Could not unarchive chat",
                                    description:
                                      error instanceof Error ? error.message : "An error occurred.",
                                  }),
                                );
                              }
                              return false;
                            }}
                          />
                        )}
                        <Button
                          type="button"
                          variant="ghost-muted"
                          size="icon-xs"
                          aria-label={`Delete ${privateLabel("Chat", thread.id, thread.title)}`}
                          onClick={() =>
                            void deleteArchivedThread(
                              scopeThreadRef(thread.environmentId, thread.id),
                              thread,
                            )
                          }
                        >
                          <Trash2Icon className="size-3.5" />
                        </Button>
                      </span>
                    </>
                  )}
                </ArchivedChatRow>
              ))}
            </ul>
          </SettingsSection>
        ))
      )}
    </SettingsPageContainer>
  );
}

/** Session boxes in the sidebar instead of title rows, with a Board of every chat. This Mac only. */
function SessionBoxesSettingRow() {
  const [layout, setLayout] = useSidebarLayout();
  return (
    <SettingsRow
      {...searchableSetting("session-boxes")}
      description="Paint each chat as a box grouped by what needs you, with a Board of every chat. Off shows the classic list. Saved on this device."
      control={
        <Switch
          checked={layout === "boxes"}
          onCheckedChange={(checked) => setLayout(checked ? "boxes" : "list")}
          aria-label="Show chats as boxes"
        />
      }
    />
  );
}

/** Which extras chat rows show; the sidebar beside Settings follows each box as it changes. */
export function ChatRowDetailsSettingRow() {
  const saved = useClientSettings((settings) => settings.hiddenChatRowDetails);
  const [hidden, setHidden] = useOptimistic(saved);
  const shown = chatRowDetailVisibility(hidden);
  function changeDetails(change: (current: readonly string[]) => readonly string[]) {
    startTransition(async () => {
      setHidden(change);
      try {
        // Apply the click to the latest list under the same lock as other device settings.
        await persistClientSettingsUpdate((current) => ({
          ...current,
          hiddenChatRowDetails: change(current.hiddenChatRowDetails),
        }));
      } catch {
        toastManager.add({ type: "error", title: "Could not save row details" });
      }
    });
  }
  return (
    <SettingsRow
      {...searchableSetting("chat-row-details")}
      description="What chat rows show besides their title, status and time. Saved on this device."
      resetAction={
        hidden.length > 0 ? (
          <SettingResetButton label="row details" onClick={() => changeDetails(() => [])} />
        ) : null
      }
    >
      <div className="grid grid-cols-1 gap-x-6 gap-y-2 pt-2.5 pb-2 sm:grid-cols-2">
        {chatRowDetailsFor("web").map((detail) => (
          <label
            key={detail.id}
            className="flex cursor-pointer items-center gap-2 text-sm text-foreground"
          >
            <Checkbox
              checked={shown[detail.id]}
              onCheckedChange={(checked) =>
                changeDetails((current) => toggleChatRowDetail(current, detail.id, checked))
              }
            />
            {detail.label}
          </label>
        ))}
      </div>
    </SettingsRow>
  );
}

function ChatListTabsSettingRow() {
  const enabled = useAtomValue(chatListTabsEnabledAtom);
  const canWrite = useSharedSettingsSyncTargetIds().length > 0;
  const updateSettings = useUpdateEnvironmentSettings(null);
  return (
    <SettingsRow
      {...searchableSetting("chat-list-tabs")}
      description="Show tabs for your folders above the chat list."
      resetAction={
        enabled === false && canWrite ? (
          <SettingResetButton
            label="chat list tabs"
            onClick={() => updateSettings({ chatListTabsEnabled: true })}
          />
        ) : null
      }
      control={
        <Switch
          aria-label="Chat list tabs"
          disabled={!canWrite}
          checked={enabled !== false}
          onCheckedChange={(checked) => updateSettings({ chatListTabsEnabled: checked })}
        />
      }
    />
  );
}
