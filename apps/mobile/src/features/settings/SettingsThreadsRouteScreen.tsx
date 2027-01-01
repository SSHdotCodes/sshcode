import { AuthSettingsWriteScope } from "@t3tools/contracts";
import { readEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";
import { AutoSettleDaysField } from "./components/AutoSettleDaysField";
import { ScreenScrollView as ScrollView } from "../../components/ScreenScrollView";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import { supportsSharedSettingsSync } from "@t3tools/client-runtime/state/shared-settings";
import { AppText as Text } from "../../components/AppText";
import { mobilePreferencesAtom, updateMobilePreferencesAtom } from "../../state/preferences";
import { chatListTabsEnabledAtom, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsDisclosureSection } from "./components/SettingsDisclosureSection";
import { SettingsProjectOverridesSection } from "./components/SettingsProjectOverridesSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { ProjectGroupingSection } from "./SettingsProjectGroupingRouteScreen";
import { FollowUpSection } from "./SettingsFollowUpRouteScreen";
import { useHomeListLayout } from "../sessionBoxes/useHomeListLayout";
import { SettingsScreen } from "./components/SettingsScreen";
import {
  AndroidSettingsEnvironmentFilter,
  SettingsEnvironmentFilterHeader,
} from "./components/SettingsEnvironmentFilterHeader";
import { planAutoSettleSettingsSync } from "./autoSettleSettingsSync";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import { resolveMobileSettingsTargets, uniformMobileSetting } from "./settings-scoped-server";
import { alertSettingsNotSaved } from "./settingsNotSavedAlert";
import { useSettingsWrites } from "./useSettingsWrites";

export function SettingsThreadsRouteScreen() {
  const insets = useSafeAreaInsets();

  return (
    <>
      <SettingsEnvironmentFilterHeader />
      <SettingsScreen title="Chats" trailing={<AndroidSettingsEnvironmentFilter />}>
        <ScrollView
          contentInsetAdjustmentBehavior="automatic"
          showsVerticalScrollIndicator={false}
          className="flex-1"
          contentContainerClassName="gap-6 px-5 pt-4"
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
        >
          <ChatListLayoutSection />
          <FollowUpSection />
          <AutoSettleSettingsRows />
          <LegacySettingsSection />
        </ScrollView>
      </SettingsScreen>
    </>
  );
}

function ChatListLayoutSection() {
  const [layout, setLayout] = useHomeListLayout();
  const enabled = useAtomValue(chatListTabsEnabledAtom);
  const { availableTargets } = useSettingsEnvironmentFilter();
  const writable = useEnvironmentsWithScope(availableTargets, AuthSettingsWriteScope);
  const syncTargets = availableTargets.filter(
    (target) => supportsSharedSettingsSync(target) && writable.has(target.environmentId),
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  const [chosen, setChosen] = useState<boolean | null>(null);
  const showTabs = async (value: boolean) => {
    const targets = syncTargets.filter(({ environmentId }) =>
      readEnvironmentScope(environmentId, AuthSettingsWriteScope),
    );
    setChosen(value);
    try {
      alertSettingsNotSaved(
        await Promise.all(
          targets.map(async ({ environmentId, label }) => ({
            label,
            result: await updateSettings({
              environmentId,
              input: { patch: { chatListTabsEnabled: value } },
            }),
          })),
        ),
      );
    } finally {
      setChosen(null);
    }
  };
  return (
    <View className="gap-3">
      <SettingsSection title="Chat list">
        <SettingsSwitchRow
          icon="folder"
          label="Chat list tabs"
          subtitle="Show tabs for your folders above the chat list"
          value={chosen ?? enabled !== false}
          disabled={syncTargets.length === 0 || chosen !== null}
          onValueChange={(value) => void showTabs(value)}
        />
        <SettingsSwitchRow
          icon="square.on.square"
          label="Show chats as boxes"
          subtitle="Group chats by what needs your attention."
          value={layout === "boxes"}
          onValueChange={(value) => setLayout(value ? "boxes" : "list")}
        />
      </SettingsSection>
      <Text className="px-2 text-sm text-foreground-muted">
        Boxes show each chat as a painted square with what its agent is doing, grouped by what needs
        you. Turn off for the classic list with swipe actions.
      </Text>
    </View>
  );
}

const AUTO_SETTLE_DEFAULT_DAYS = DEFAULT_SERVER_SETTINGS.sidebarAutoSettleAfterDays ?? 3;

/**
 * Mobile edits auto-settle defaults across selected capable targets.
 */
function AutoSettleSettingsRows() {
  const { selectedTargets, projectGroups, selectedProjectKey } = useSettingsEnvironmentFilter();
  const selectedProject = projectGroups.find((group) => group.key === selectedProjectKey);
  const writableEnvironments = useEnvironmentsWithScope(selectedTargets, AuthSettingsWriteScope);
  const projectSelected = selectedProjectKey !== null;

  const syncEnvironments = selectedTargets.filter(supportsSharedSettingsSync);
  const syncTargets = resolveMobileSettingsTargets(
    syncEnvironments,
    projectSelected ? (selectedProject?.members.map((member) => member.project) ?? []) : null,
  );
  const canWriteSettings =
    syncTargets.length > 0 &&
    syncTargets.every((target) => writableEnvironments.has(target.environment.environmentId));
  const {
    displayTargets,
    saving,
    write,
    clearProjectOverrides: clearOverrides,
  } = useSettingsWrites(syncTargets, projectSelected);
  const reference = displayTargets[0] ?? null;
  const referenceSettings = reference?.settings ?? null;

  if (reference === null || referenceSettings === null) {
    return null;
  }

  const { patch: autoSettlePatch, mismatches } = planAutoSettleSettingsSync(
    {
      environmentId: reference.environment.environmentId,
      projectId: reference.projectId,
      settings: referenceSettings,
    },
    displayTargets.map((target) => ({
      environmentId: target.environment.environmentId,
      projectId: target.projectId,
      label: target.environment.label,
      settings: target.settings,
    })),
  );

  const supportsProjectOverrides = syncTargets.every(
    (target) =>
      target.environment.serverConfig.environment.capabilities.projectSettingsOverrides === true,
  );
  const disabled = !canWriteSettings || saving || (projectSelected && !supportsProjectOverrides);
  const hasProjectOverrides =
    projectSelected &&
    syncTargets.some(
      (target) =>
        target.sources.sidebarAutoSettleOnMerge === "project" ||
        target.sources.sidebarAutoSettleAfterDays === "project",
    );
  const afterDays = referenceSettings.sidebarAutoSettleAfterDays;

  return (
    <View className="gap-6">
      {projectSelected ? (
        <SettingsProjectOverridesSection
          projectLabel={selectedProject?.label ?? "Unavailable project"}
          hasOverrides={hasProjectOverrides}
          supportsOverrides={supportsProjectOverrides}
          pending={saving}
          disabled={!canWriteSettings}
          onClear={() => clearOverrides(["sidebarAutoSettleOnMerge", "sidebarAutoSettleAfterDays"])}
        />
      ) : null}
      {!projectSelected ? (
        <SettingsSection title="Usage limits">
          <SettingsSwitchRow
            icon="clock"
            label="Continue stopped chats"
            subtitle="Resume chats after a usage reset, or if a signed-out account works again within a day."
            value={uniformMobileSetting(displayTargets, "autoResumeLimitedThreads")}
            disabled={disabled}
            onValueChange={(value) => write({ autoResumeLimitedThreads: value })}
          />
          <SettingsSwitchRow
            icon="clock"
            label="Snooze limited chats"
            subtitle="Snooze chats until their usage limits reset."
            value={uniformMobileSetting(displayTargets, "snoozeLimitedThreads")}
            disabled={disabled}
            onValueChange={(value) => write({ snoozeLimitedThreads: value })}
          />
        </SettingsSection>
      ) : null}
      <SettingsSection title="Auto-settle">
        <SettingsSwitchRow
          icon="arrow.triangle.branch"
          label="Auto-settle merged chats"
          subtitle="Mark chats as settled when their pull requests merge."
          value={referenceSettings.sidebarAutoSettleOnMerge}
          disabled={disabled}
          onValueChange={(value) => write({ sidebarAutoSettleOnMerge: value })}
        />
        <SettingsSwitchRow
          icon="clock"
          label="Auto-settle inactive chats"
          subtitle="Mark chats as settled after a period of inactivity."
          value={afterDays !== null}
          disabled={disabled}
          onValueChange={(value) =>
            write({ sidebarAutoSettleAfterDays: value ? AUTO_SETTLE_DEFAULT_DAYS : null })
          }
        />
        {afterDays !== null ? (
          <View className="min-h-14 flex-row items-center gap-3 px-4 py-3">
            <View className="size-6" />
            <Text className="flex-1 text-base text-foreground">Inactive days</Text>
            <AutoSettleDaysField
              value={afterDays}
              disabled={disabled}
              onValueChange={(value) => write({ sidebarAutoSettleAfterDays: value })}
            />
          </View>
        ) : null}
      </SettingsSection>
      {!saving && mismatches.length > 0 ? (
        <SettingsSection title="Across environments">
          <View className="gap-3 p-4">
            <Text className="text-base text-foreground">Auto-settle defaults differ</Text>
            <Text className="text-sm text-foreground-muted">
              {mismatches.map((mismatch) => mismatch.label).join(", ")}
            </Text>
            <Pressable
              accessibilityRole="button"
              disabled={disabled}
              hitSlop={6}
              onPress={() => write(autoSettlePatch)}
              className="self-start rounded-full bg-subtle px-4 py-2 active:opacity-70"
            >
              <Text className="text-sm font-t3-medium text-foreground">
                Apply auto-settle defaults
              </Text>
            </Pressable>
          </View>
        </SettingsSection>
      ) : null}
    </View>
  );
}

/**
 * Device-local legacy toggles. Mobile has no client-settings sync, so this is
 * the counterpart of web's Settings › General › Legacy features backed by
 * mobile preferences.
 */
function LegacySettingsSection() {
  const savePreferences = useAtomSet(updateMobilePreferencesAtom);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const planModeEnabled =
    AsyncResult.isSuccess(preferences) && preferences.value.planModeEnabled === true;

  return (
    <SettingsDisclosureSection
      title="Legacy features"
      description="Project grouping and the Build/Plan control."
    >
      <ProjectGroupingSection />
      <SettingsSection title="Legacy">
        <SettingsSwitchRow
          icon="hammer"
          label="Plan mode"
          value={planModeEnabled}
          onValueChange={(value) => savePreferences({ planModeEnabled: value })}
        />
      </SettingsSection>
      <Text className="px-2 text-sm text-foreground-muted">
        Plan mode restores the Build/Plan control. When off, every task runs in Build mode.
      </Text>
    </SettingsDisclosureSection>
  );
}
