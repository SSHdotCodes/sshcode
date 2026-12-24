import { useWorkflowsEnabled } from "../workflows/state";
import { useBotEntries, useBotsEnabled } from "../bots/state";
import { agentBehaviorSummary } from "@t3tools/client-runtime/state/agent-behavior";
import { useSyncedAgentBehavior } from "./agents/useSyncedAgentBehavior";
import { ScreenScrollView as ScrollView } from "../../components/ScreenScrollView";
import { useAuth, useUser } from "@clerk/expo";
import { useNavigation } from "@react-navigation/native";
import { useMemo, useState, type ReactNode } from "react";
import { Platform, Pressable, TextInput, View } from "react-native";
import { deriveProjectGroupLabel } from "@t3tools/client-runtime/state/project-grouping";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { usePrivacyLabel } from "../../state/use-privacy-mode";
import { hasCloudPublicConfig } from "../cloud/publicConfig";
import { useAdaptiveWorkspaceLayout } from "../layout/AdaptiveWorkspaceLayout";
import { NativeHeaderToolbar, NativeStackScreenOptions } from "../../native/StackHeader";
import { useSavedRemoteConnections } from "../../state/use-remote-environment-registry";
import { useOverviewEnabled } from "../overview/useOverview";
import { SETTINGS_TINT } from "./settingsTints";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsScreen } from "./components/SettingsScreen";
import {
  AndroidSettingsEnvironmentFilter,
  SettingsEnvironmentFilterHeader,
} from "./components/SettingsEnvironmentFilterHeader";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import {
  describeSettingsReach,
  filterSettingsIndexSections,
  visibleSettingsIndexSections,
  type SettingsIndexEntry,
} from "./settingsIndex.logic";

export function SettingsRouteScreen() {
  const navigation = useNavigation();
  const { layout } = useAdaptiveWorkspaceLayout();
  const content = hasCloudPublicConfig() ? (
    <ConfiguredSettingsRouteScreen />
  ) : (
    <LocalSettingsRouteScreen />
  );

  return (
    <>
      {Platform.OS === "ios" ? (
        <NativeStackScreenOptions options={{ headerBackVisible: !layout.usesSplitView }} />
      ) : null}
      {Platform.OS === "ios" && layout.usesSplitView ? (
        <>
          <NativeHeaderToolbar placement="left">
            <NativeHeaderToolbar.Button
              accessibilityLabel="Go back"
              icon="chevron.left"
              onPress={() => navigation.goBack()}
            />
          </NativeHeaderToolbar>
        </>
      ) : null}
      <SettingsEnvironmentFilterHeader closeSettings />
      {Platform.OS === "android" ? (
        <SettingsScreen title="Settings" trailing={<AndroidSettingsEnvironmentFilter />}>
          {content}
        </SettingsScreen>
      ) : (
        content
      )}
    </>
  );
}

function ConfiguredSettingsRouteScreen() {
  const navigation = useNavigation();
  const { isLoaded, isSignedIn } = useAuth({ treatPendingAsSignedOut: false });
  const { user } = useUser();
  const accountLabel = !isLoaded
    ? "Checking"
    : !isSignedIn
      ? "Sign in"
      : (user?.primaryEmailAddress?.emailAddress ?? "Signed in");

  return (
    <SettingsIndexSections
      accountRow={
        <SettingsRow
          icon="person.crop.circle"
          tint={SETTINGS_TINT.blue}
          label="T3 Account"
          value={accountLabel}
          valuePosition={isSignedIn ? "below" : undefined}
          disabled={!isLoaded}
          onPress={() => navigation.navigate("SettingsSheet", { screen: "SettingsAuth" })}
        />
      }
    />
  );
}

function LocalSettingsRouteScreen() {
  return <SettingsIndexSections />;
}

/** Settings > Agents, with the levels that differ from Default under its name. */
function AgentsSettingsRow(props: { readonly disabled: boolean }) {
  const navigation = useNavigation();
  const { levels } = useSyncedAgentBehavior();
  return (
    <SettingsRow
      icon="slider.horizontal.3"
      tint={SETTINGS_TINT.blue}
      label="Agents"
      value={agentBehaviorSummary(levels)}
      valuePosition="below"
      onPress={() =>
        navigation.navigate("SettingsSheet", {
          screen: "SettingsContent",
          params: { screen: "SettingsAgents" },
        })
      }
      disabled={props.disabled}
    />
  );
}

/** Settings > Bots, with whether they are on and how many there are. */
function BotsSettingsRow(props: { readonly disabled: boolean }) {
  const navigation = useNavigation();
  const { enabled } = useBotsEnabled();
  const count = useBotEntries().length;
  return (
    <SettingsRow
      icon="bot.face"
      tint={SETTINGS_TINT.indigo}
      label="Bots"
      value={!enabled ? "Off" : count === 1 ? "1 bot" : count > 1 ? `${count} bots` : "On"}
      onPress={() =>
        navigation.navigate("SettingsSheet", {
          screen: "SettingsContent",
          params: { screen: "SettingsBots" },
        })
      }
      disabled={props.disabled}
    />
  );
}

/** The Overview prototype's switch; saved on this phone. */
function OverviewSwitchRow() {
  const [enabled, setEnabled] = useOverviewEnabled();
  return (
    <SettingsSwitchRow
      icon={{ ios: "binoculars", android: "visibility" }}
      iconTint={SETTINGS_TINT.red}
      label="Overview"
      subtitle="See job updates across computers, answer requests and ask about your chats."
      value={enabled}
      onValueChange={setEnabled}
    />
  );
}

/** Workflows' switch; saved on the selected environments. */
function WorkflowsSwitchRow(props: { readonly disabledForProject: boolean }) {
  const { selectedTargets } = useSettingsEnvironmentFilter();
  const [workflowsEnabled, setWorkflowsEnabled, canEditWorkflows] = useWorkflowsEnabled(
    selectedTargets.map((target) => target.environmentId),
  );
  return (
    <SettingsSwitchRow
      icon="arrow.triangle.branch"
      iconTint={SETTINGS_TINT.teal}
      label="Workflows (beta)"
      subtitle="Draw a team of agents and follow its work."
      value={workflowsEnabled}
      disabled={!canEditWorkflows || props.disabledForProject}
      onValueChange={setWorkflowsEnabled}
    />
  );
}

/** One landing row by id; `SETTINGS_INDEX_SECTIONS` decides order, label and availability. */
function SettingsIndexEntryRow(props: {
  readonly entry: SettingsIndexEntry;
  readonly accountRow: ReactNode;
  readonly noServerTargets: boolean;
  readonly projectLabel: string;
  readonly projectSelected: boolean;
  readonly environmentCount: number;
}) {
  const navigation = useNavigation();
  const { entry, noServerTargets } = props;
  const label = entry.label;
  switch (entry.id) {
    case "project-overview":
      return (
        <SettingsRow
          icon="folder"
          tint={SETTINGS_TINT.blue}
          label={label}
          value={props.projectLabel}
          valuePosition="below"
          target="SettingsProjectOverview"
        />
      );
    case "appearance":
      return (
        <SettingsRow
          icon="paintpalette"
          tint={SETTINGS_TINT.indigo}
          label={label}
          target="SettingsAppearance"
        />
      );
    case "chats":
      return (
        <SettingsRow
          icon="text.bubble"
          tint={SETTINGS_TINT.blue}
          label={label}
          target="SettingsThreads"
        />
      );
    case "notifications":
      return (
        <SettingsRow
          icon="bell.badge"
          tint={SETTINGS_TINT.red}
          label={label}
          target="SettingsNotifications"
        />
      );
    case "keyboard":
      return (
        <SettingsRow
          icon="keyboard"
          tint={SETTINGS_TINT.gray}
          label={label}
          target="SettingsKeyboard"
        />
      );
    case "microphone":
      return (
        <SettingsRow
          icon="mic"
          tint={SETTINGS_TINT.orange}
          label={label}
          target="SettingsMicrophone"
        />
      );
    case "bottom-bar":
      return (
        <SettingsRow
          icon="slider.horizontal.3"
          tint={SETTINGS_TINT.teal}
          label={label}
          target="SettingsStatusAccessory"
        />
      );
    case "archived":
      return (
        <SettingsRow
          icon="archivebox"
          tint={SETTINGS_TINT.brown}
          label={label}
          target="SettingsArchive"
        />
      );
    case "agents":
      return <AgentsSettingsRow disabled={noServerTargets} />;
    case "bots":
      return <BotsSettingsRow disabled={noServerTargets} />;
    case "new-chats":
      return (
        <SettingsRow
          icon="text.bubble"
          tint={SETTINGS_TINT.green}
          label={label}
          target="SettingsEnvironmentNewThreads"
          disabled={noServerTargets}
        />
      );
    case "provider-accounts":
      return (
        <SettingsRow
          icon="person.crop.circle"
          tint={SETTINGS_TINT.cyan}
          label={label}
          target="SettingsProviderAccounts"
          disabled={noServerTargets}
        />
      );
    case "model-rankings":
      return (
        <SettingsRow
          icon="star"
          tint={SETTINGS_TINT.yellow}
          label={label}
          onPress={() =>
            navigation.navigate("SettingsSheet", {
              screen: "SettingsContent",
              params: { screen: "SettingsModelRankings" },
            })
          }
          disabled={noServerTargets}
        />
      );
    case "tools":
      return (
        <SettingsRow
          icon="hammer"
          tint={SETTINGS_TINT.graphite}
          label={label}
          disabled={noServerTargets}
          onPress={() =>
            navigation.navigate("SettingsSheet", {
              screen: "SettingsContent",
              params: { screen: "SettingsTools" },
            })
          }
        />
      );
    case "skills":
      return (
        <SettingsRow
          icon="sparkles"
          tint={SETTINGS_TINT.purple}
          label={label}
          onPress={() =>
            navigation.navigate("SettingsSheet", {
              screen: "SettingsContent",
              params: { screen: "SettingsSkills" },
            })
          }
        />
      );
    case "computer-use":
      return (
        <SettingsRow
          icon="desktopcomputer"
          tint={SETTINGS_TINT.indigo}
          label={label}
          disabled={noServerTargets}
          onPress={() =>
            navigation.navigate("SettingsSheet", {
              screen: "SettingsContent",
              params: { screen: "SettingsComputerUse" },
            })
          }
        />
      );
    case "agent-behavior":
      return (
        <SettingsRow
          icon="text.alignleft"
          tint={SETTINGS_TINT.orange}
          label={label}
          target="SettingsEnvironmentAgentBehavior"
          disabled={noServerTargets}
        />
      );
    case "scheduled-tasks":
      return (
        <SettingsRow
          icon="clock"
          tint={SETTINGS_TINT.pink}
          label={label}
          target="SettingsScheduledTasks"
        />
      );
    case "account":
      return props.accountRow;
    case "environments":
      return (
        <SettingsRow
          icon="desktopcomputer"
          tint={SETTINGS_TINT.blue}
          label={label}
          value={`${props.environmentCount}`}
          valuePosition="trailing"
          target="SettingsEnvironments"
        />
      );
    case "maintenance":
      return (
        <SettingsRow
          icon="arrow.clockwise"
          tint={SETTINGS_TINT.gray}
          label={label}
          target="SettingsEnvironmentMaintenance"
          disabled={noServerTargets}
        />
      );
    case "source-control":
      return (
        <SettingsRow
          icon="arrow.triangle.branch"
          tint={SETTINGS_TINT.orange}
          label={label}
          target="SettingsEnvironmentSourceControl"
          disabled={noServerTargets}
        />
      );
    case "overview":
      return <OverviewSwitchRow />;
    case "workflows":
      return <WorkflowsSwitchRow disabledForProject={props.projectSelected} />;
    case "notes":
      return (
        <SettingsRow
          icon="checklist"
          tint={SETTINGS_TINT.yellow}
          label={label}
          target="SettingsNotes"
        />
      );
    case "usage":
      return (
        <SettingsRow
          icon="chart.bar.xaxis"
          tint={SETTINGS_TINT.green}
          label={label}
          target="SettingsUsage"
        />
      );
    case "mac-only":
      return null;
    case "about":
      return (
        <SettingsRow
          icon="info.circle"
          tint={SETTINGS_TINT.gray}
          label={label}
          target="SettingsAbout"
        />
      );
  }
}

/** Narrows the landing in place; the field stays above the list like the Settings app's. */
function SettingsIndexSearchField(props: {
  readonly value: string;
  readonly onChangeText: (value: string) => void;
}) {
  return (
    <View className="min-h-11 flex-row items-center gap-2 rounded-full bg-grouped-card pl-3.5 pr-1">
      <SymbolView
        name="magnifyingglass"
        size={16}
        tintColorClassName="accent-icon-subtle"
        type="monochrome"
      />
      <TextInput
        accessibilityLabel="Search settings"
        autoCapitalize="none"
        autoCorrect={false}
        className="min-h-11 min-w-0 flex-1 px-0 py-0 text-base text-foreground"
        onChangeText={props.onChangeText}
        placeholder="Search settings"
        placeholderTextColorClassName="accent-placeholder"
        returnKeyType="search"
        value={props.value}
      />
      {props.value.length > 0 ? (
        <Pressable
          accessibilityLabel="Clear settings search"
          accessibilityRole="button"
          className="size-9 items-center justify-center"
          hitSlop={4}
          onPress={() => props.onChangeText("")}
        >
          <SymbolView name="xmark.circle.fill" size={17} tintColorClassName="accent-icon-subtle" />
        </Pressable>
      ) : null}
    </View>
  );
}

function SettingsIndexSections(props: { readonly accountRow?: ReactNode }) {
  const insets = useSafeAreaInsets();
  const privateLabel = usePrivacyLabel();
  const { savedConnectionsById } = useSavedRemoteConnections();
  const { selectedTargets, projectGroups, selectedProjectKey } = useSettingsEnvironmentFilter();
  const [query, setQuery] = useState("");
  const noServerTargets = selectedTargets.length === 0;
  const selectedProject = projectGroups.find((group) => group.key === selectedProjectKey);
  const scopedProjectMembers =
    selectedProject?.members
      .map((member) => member.project)
      .filter((project) =>
        selectedTargets.some((target) => target.environmentId === project.environmentId),
      ) ?? [];
  const projectLabel =
    scopedProjectMembers.length > 0
      ? deriveProjectGroupLabel({
          representative: scopedProjectMembers[0]!,
          members: scopedProjectMembers,
        })
      : (selectedProject?.label ?? "Unavailable project");
  const hasCloud = hasCloudPublicConfig();
  const sections = useMemo(
    () =>
      visibleSettingsIndexSections({
        hasProject: selectedProjectKey !== null,
        hasCloud,
        isIos: Platform.OS === "ios",
        isPad: Platform.OS === "ios" && Platform.isPad,
      }),
    [hasCloud, selectedProjectKey],
  );
  const shownSections = useMemo(
    () => filterSettingsIndexSections(query, sections),
    [query, sections],
  );
  // The environments the server-backed rows edit, so a change's reach is
  // visible before opening the scope filter.
  const reach = describeSettingsReach({
    environmentLabels: selectedTargets.map((target) =>
      privateLabel("Computer", target.environmentId, target.label),
    ),
    projectLabel:
      selectedProjectKey === null
        ? null
        : privateLabel("Project", selectedProjectKey, projectLabel),
  });
  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-4 px-5 pt-4 ios:gap-5"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <View className="gap-2">
          <SettingsIndexSearchField value={query} onChangeText={setQuery} />
          <Text
            className={
              Platform.OS === "android"
                ? "px-4 text-sm text-foreground-muted"
                : "px-2 text-sm text-foreground-muted"
            }
          >
            {reach}
          </Text>
        </View>

        {shownSections.map((section) => (
          <SettingsSection key={section.title} title={section.title} separated={section.separated}>
            {section.entries.map((entry) => (
              <SettingsIndexEntryRow
                key={entry.id}
                entry={entry}
                accountRow={props.accountRow}
                noServerTargets={noServerTargets}
                projectLabel={projectLabel}
                projectSelected={selectedProjectKey !== null}
                environmentCount={Object.keys(savedConnectionsById).length}
              />
            ))}
          </SettingsSection>
        ))}

        {shownSections.length === 0 ? (
          <View accessibilityLiveRegion="polite" className="items-center gap-2 px-6 py-10">
            <Text className="text-center text-base text-foreground-muted">
              No settings match “{query.trim()}”
            </Text>
            <Pressable
              accessibilityRole="button"
              className="min-h-11 justify-center px-4 active:opacity-60"
              onPress={() => setQuery("")}
            >
              <Text className="font-t3-medium text-primary-text">Show all settings</Text>
            </Pressable>
          </View>
        ) : null}
      </ScrollView>
    </View>
  );
}
