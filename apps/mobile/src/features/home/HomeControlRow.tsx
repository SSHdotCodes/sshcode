import { useNavigation } from "@react-navigation/native";
import type { ChatTabView } from "@t3tools/client-runtime/state/chat-tabs";
import { ALL_CHATS_TAB } from "@t3tools/client-runtime/state/chat-tabs";
import { CLAUDE_RC_TAB } from "@t3tools/contracts";
import * as Haptics from "expo-haptics";
import type { ReactNode } from "react";
import { Pressable, ScrollView, useWindowDimensions, View } from "react-native";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { HarnessMascot } from "../../components/HarnessMascot";
import { TrailingFadeScroll } from "../../components/TrailingFadeScroll";
import { cn } from "../../lib/cn";
import { useEnvironmentDisplayLabels } from "../../state/environment-labels";
import { usePrivacyLabel } from "../../state/use-privacy-mode";
import {
  useOverviewEnabled,
  useOverviewEnvironmentId,
  useOverviewThread,
} from "../overview/useOverview";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { useWorkflowsEnabled } from "../workflows/state";
import { compactMachineLabel } from "./machineTabLabels";

/** The neutral fill of the chosen tab: the same quiet fill as the open chat's row. */
function chosenFill(dark: boolean) {
  return { backgroundColor: dark ? "rgba(255, 255, 255, 0.1)" : "rgba(0, 0, 0, 0.06)" };
}

/**
 * The chat list's one control row. Computer tabs (All first, then each computer with chats) and
 * any named chat tabs scroll at the left; Terminal, Workflows and Overview stay fixed at the
 * right. All clears both filters. The wide list pane passes `compact`, which leaves Overview as
 * its icon; every icon-only control keeps its spoken label.
 */
export function HomeControlRow(props: {
  readonly machines: ReadonlyMap<string, { readonly needsYou: number; readonly unread: boolean }>;
  readonly unknownCountEnvironments?: ReadonlySet<string>;
  readonly selectedMachine: string | null;
  readonly onSelectMachine: (id: string | null) => void;
  readonly chatTabs: {
    readonly tabs: ReadonlyArray<ChatTabView>;
    readonly selected: string;
    readonly select: (key: string) => void;
    readonly enabled: boolean;
  };
  readonly compact?: boolean;
  readonly onOpenOverview?: () => void;
  readonly onOpenWorkflows?: () => void;
}) {
  const { chatTabs } = props;
  const dark = useAppearancePreferences().themeAppearance === "dark";
  const environmentLabels = useEnvironmentDisplayLabels();
  const { width } = useWindowDimensions();
  const narrow = props.compact || width < 520;
  const privateLabel = usePrivacyLabel();
  const terminalOpen = chatTabs.enabled && chatTabs.selected === CLAUDE_RC_TAB;
  const namedTabOpen = chatTabs.selected !== ALL_CHATS_TAB && !terminalOpen;
  const machineIds = props.machines.size >= 2 ? [...props.machines.keys()] : [];
  const showChats = () => {
    if (chatTabs.selected !== ALL_CHATS_TAB) chatTabs.select(ALL_CHATS_TAB);
  };
  const tab = (input: {
    readonly key: string;
    readonly label: string;
    readonly accessibilityLabel: string;
    readonly chosen: boolean;
    readonly mark?: "attention" | "active" | null;
    readonly onPress: () => void;
  }) => (
    <Pressable
      key={input.key}
      accessibilityRole="tab"
      accessibilityLabel={input.accessibilityLabel}
      accessibilityState={{ selected: input.chosen }}
      onPress={() => {
        void Haptics.selectionAsync();
        input.onPress();
      }}
      className="flex-row items-center gap-1.5 rounded-[9px] px-[11px] py-1.5 active:opacity-70"
      style={input.chosen ? chosenFill(dark) : undefined}
    >
      <Text
        numberOfLines={1}
        className={cn(
          "max-w-40 text-sm font-t3-medium",
          input.chosen ? "text-foreground" : "text-foreground-tertiary",
        )}
      >
        {input.label}
      </Text>
      {input.mark && !input.chosen ? (
        <View
          className={cn(
            "size-1.5 rounded-full",
            input.mark === "attention" ? "bg-adaptive-amber-700-400" : "bg-adaptive-blue-600-400",
          )}
        />
      ) : null}
    </Pressable>
  );

  const allSummary = {
    needsYou: [...props.machines.values()].reduce((sum, machine) => sum + machine.needsYou, 0),
    unread: [...props.machines.values()].some((machine) => machine.unread),
  };
  const machineTab = (id: string | null) => {
    const summary =
      id === null ? allSummary : (props.machines.get(id) ?? { needsYou: 0, unread: false });
    const countsKnown =
      id === null
        ? !props.unknownCountEnvironments?.size
        : !props.unknownCountEnvironments?.has(id);
    const label =
      id === null ? "All" : privateLabel("Computer", id, environmentLabels.get(id) ?? "Computer");
    const chosen = !terminalOpen && props.selectedMachine === id && (id !== null || !namedTabOpen);
    return tab({
      key: id ?? "all",
      label: narrow ? compactMachineLabel(label, environmentLabels) : label,
      accessibilityLabel: `${id === null ? "All chats" : label}${countsKnown && summary.needsYou ? `, ${summary.needsYou} need you` : ""}${countsKnown && summary.unread ? ", unread" : ""}`,
      chosen,
      mark: countsKnown && summary.needsYou ? "attention" : null,
      onPress: () => {
        if (id === null || props.selectedMachine !== id) props.onSelectMachine(id);
        if (id === null || terminalOpen) showChats();
      },
    });
  };

  return (
    // The tabs fade out over their last 24 pt, 8 pt clear of the fixed buttons.
    <View className="h-11 flex-row items-center gap-2 pl-3.5 pr-3">
      <TrailingFadeScroll fadeWidth={24}>
        {(fade) => (
          <ScrollView
            {...fade}
            horizontal
            showsHorizontalScrollIndicator={false}
            // Fills the fade mask's height so the tabs centre on the same line as the icons.
            className="grow"
            contentContainerClassName="items-center gap-0.5 pr-2"
            accessibilityRole="tablist"
          >
            {machineTab(null)}
            {machineIds.map((id) => machineTab(id))}
            {chatTabs.enabled
              ? chatTabs.tabs.map((chatTab) => {
                  const name = privateLabel("Tab", chatTab.key, chatTab.name);
                  const chosen = chatTabs.selected === chatTab.key;
                  return tab({
                    key: `tab:${chatTab.key}`,
                    label: name,
                    accessibilityLabel: chatTab.attention
                      ? `${name}, a chat needs you`
                      : chatTab.working
                        ? `${name}, a chat is working`
                        : name,
                    chosen,
                    mark: chatTab.attention ? "attention" : chatTab.working ? "active" : null,
                    // The open tab closes on a second tap, back to every chat.
                    onPress: () => chatTabs.select(chosen ? ALL_CHATS_TAB : chatTab.key),
                  });
                })
              : null}
          </ScrollView>
        )}
      </TrailingFadeScroll>
      <View className="flex-row items-center gap-0.5">
        {chatTabs.enabled ? (
          <ControlIcon
            label="Terminal"
            role="tab"
            chosen={terminalOpen}
            dark={dark}
            onPress={() => chatTabs.select(terminalOpen ? ALL_CHATS_TAB : CLAUDE_RC_TAB)}
          >
            <SymbolView
              name="terminal"
              size={17}
              tintColorClassName={terminalOpen ? "accent-foreground" : "accent-foreground-muted"}
              type="monochrome"
            />
          </ControlIcon>
        ) : null}
        <WorkflowsControl dark={dark} onPress={props.onOpenWorkflows} />
        <OverviewControl
          compact={props.compact === true}
          dark={dark}
          onPress={props.onOpenOverview}
        />
      </View>
    </View>
  );
}

function ControlIcon(props: {
  readonly label: string;
  readonly hint?: string;
  readonly role: "tab" | "button";
  readonly chosen?: boolean;
  readonly dark: boolean;
  readonly onPress: () => void;
  readonly children: ReactNode;
}) {
  return (
    <Pressable
      accessibilityRole={props.role}
      accessibilityLabel={props.label}
      accessibilityHint={props.hint}
      accessibilityState={props.role === "tab" ? { selected: props.chosen === true } : undefined}
      hitSlop={4}
      onPress={() => {
        void Haptics.selectionAsync();
        props.onPress();
      }}
      className="h-[34px] min-w-9 items-center justify-center rounded-[9px] px-2 active:opacity-60"
      style={props.chosen ? chosenFill(props.dark) : undefined}
    >
      {props.children}
    </Pressable>
  );
}

function WorkflowsControl(props: { readonly dark: boolean; readonly onPress?: () => void }) {
  const [enabled] = useWorkflowsEnabled();
  const navigation = useNavigation();
  if (!enabled) return null;
  return (
    <ControlIcon
      label="Workflows, beta"
      role="button"
      dark={props.dark}
      onPress={props.onPress ?? (() => navigation.navigate("Workflows"))}
    >
      <SymbolView
        name="arrow.triangle.branch"
        size={16}
        tintColorClassName="accent-foreground-muted"
        type="monochrome"
      />
    </ControlIcon>
  );
}

/** Overview: its mascot (busy while Overview is looking) and, with room, its name. */
function OverviewControl(props: {
  readonly compact: boolean;
  readonly dark: boolean;
  readonly onPress?: () => void;
}) {
  const navigation = useNavigation();
  const [enabled] = useOverviewEnabled();
  const thread = useOverviewThread(useOverviewEnvironmentId());
  if (!enabled) return null;
  const looking = thread?.activityRunStatus != null;
  return (
    <ControlIcon
      label="Overview"
      hint="Ask what your chats are up to"
      role="button"
      dark={props.dark}
      onPress={props.onPress ?? (() => navigation.navigate("Overview"))}
    >
      <View className="flex-row items-center gap-1.5">
        <HarnessMascot driver="claudeAgent" state={looking ? "working" : "idle"} size={18} />
        {props.compact ? null : (
          <Text className="text-sm font-t3-medium text-foreground-muted" numberOfLines={1}>
            Overview
          </Text>
        )}
      </View>
    </ControlIcon>
  );
}
