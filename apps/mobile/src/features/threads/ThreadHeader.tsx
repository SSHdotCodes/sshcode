import { useSubagentTakeover } from "./useSubagentTakeover";
import { usePrivacyLabel, usePrivacyMode } from "../../state/use-privacy-mode";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useUiMode } from "../discord/useUiMode";
import { useNavigation } from "@react-navigation/native";
import { useMemo } from "react";
import { Platform } from "react-native";
import { ScreenHeader } from "../../components/ScreenHeader";
import { ScreenHeaderButton } from "../../components/ScreenHeaderButton";
import type { ScreenHeaderAction } from "../../components/ScreenHeader.types";
import { filterThreadHeaderItems } from "../../lib/threadHeaderItems";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { useAdaptiveWorkspaceLayout } from "../layout/AdaptiveWorkspaceLayout";
import { useComputerUseStatus } from "../computer-use/useComputerUseStatus";
import type { ThreadInspectorMode } from "./thread-inspector-content-stack";
import { useThreadHeaderOptions } from "./useThreadHeaderOptions";
import { useThreadHeaderLink } from "./useThreadHeaderLink";
import { LinkedChatHeaderTitle } from "./LinkedChatHeaderTitle";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useThreadShell } from "../../state/entities";
import type { ScreenHeaderMenu, ScreenHeaderMenuItem } from "../../components/ScreenHeader.types";
import { useWorkspaceListNavigation } from "../workspace/useAndroidWorkspaceNavigation";
import { CustomSnoozeSheet } from "./CustomSnoozeSheet";
import { SubagentTakeoverSheet } from "./SubagentTakeoverSheet";
import type { ThreadChatMenuItem } from "./threadChatMenu";
import { useThreadChatMenu } from "./useThreadChatMenu";

function androidLinkMenuItems(
  items: ReadonlyArray<import("./useThreadLinkMenu").ThreadLinkMenuItem>,
  handle: (id: string) => boolean,
): ScreenHeaderMenu["items"] {
  return items.map((item) =>
    item.items
      ? {
          id: item.id,
          title: item.label,
          icon: item.icon,
          items: androidLinkMenuItems(item.items, handle),
        }
      : {
          id: item.id,
          title: item.label,
          icon: item.icon,
          onPress: () => void handle(item.id),
        },
  );
}

function androidChatMenuItems(
  items: ReadonlyArray<ThreadChatMenuItem>,
  handle: (id: string) => void,
): ScreenHeaderMenu["items"] {
  return items.map((item) =>
    item.items
      ? {
          id: item.id,
          title: item.label,
          icon: item.icon,
          items: androidChatMenuItems(item.items, handle),
        }
      : {
          id: item.id,
          title: item.label,
          icon: item.icon,
          ...(item.subtitle === undefined ? {} : { subtitle: item.subtitle }),
          ...(item.disabled ? { disabled: true } : {}),
          ...(item.checked === undefined ? {} : { selected: item.checked }),
          onPress: () => handle(item.id),
        },
  );
}

export function ThreadHeader(
  props: Omit<Parameters<typeof useThreadHeaderOptions>[0], "headerColor"> & {
    readonly hasThreadCwd: boolean;
    readonly hasWorkspaceRoot: boolean;
    readonly fileInspectorSupported: boolean;
    readonly inspectorMode: ThreadInspectorMode | null;
    readonly onToggleInspector: () => void;
    readonly onOpenGitInspector: () => void;
    readonly onOpenFilesInspector: () => void;
  },
) {
  const privateLabel = usePrivacyLabel();
  const privacy = usePrivacyMode();
  const [uiMode] = useUiMode();
  const navigation = useNavigation();
  const returnToList = useWorkspaceListNavigation("threads");
  const { layout, panes, toggleAuxiliaryPane } = useAdaptiveWorkspaceLayout();
  const { onOpenTerminal, onMergeBack } = props.gitControls;
  const { hasHarnessTheme, themeVariables, themeAppearance } = useAppearancePreferences();
  const computerUseStatus = useComputerUseStatus(
    EnvironmentId.make(props.gitControls.environmentId),
    ThreadId.make(props.gitControls.threadId),
  );
  const headerThread = useThreadShell(
    scopeThreadRef(
      EnvironmentId.make(props.gitControls.environmentId),
      ThreadId.make(props.gitControls.threadId),
    ),
  );
  const linkState = useThreadHeaderLink(headerThread);
  const { linkPeer, linkMenu, openThread } = linkState;
  const linkLine =
    linkState.linkLine ??
    (linkPeer === null
      ? null
      : `Linked with “${privateLabel("Chat", linkPeer.id, linkPeer.title)}”`);
  const openLinked =
    linkState.openLinked ??
    (() => {
      if (linkPeer !== null) openThread(linkPeer);
    });
  const headerEnvironmentId = EnvironmentId.make(props.gitControls.environmentId);
  // iOS keeps it in its native More menu.
  const takeover = useSubagentTakeover(
    headerEnvironmentId,
    Platform.OS === "android" ? headerThread : null,
  );
  const archiveChat = props.onArchiveChat;
  // Offered where Archive is: this connection can change the chat and it is still here.
  const chatMenu = useThreadChatMenu(headerThread, archiveChat !== undefined);
  // Android's chat menu; iOS puts the same items in its native More menu.
  const androidMenus = useMemo<ReadonlyArray<ScreenHeaderMenu>>(() => {
    const items: ScreenHeaderMenuItem[] = [
      ...androidLinkMenuItems(linkMenu.items, linkMenu.handle),
    ];
    if (takeover !== null)
      items.push({
        id: "take-over-subagents",
        title: takeover.label,
        icon: "arrow.down.to.line",
        onPress: takeover.onPress,
      });
    if (chatMenu.items.length > 0)
      items.push({
        id: "chat-actions",
        inline: true,
        items: androidChatMenuItems(chatMenu.items, chatMenu.handle),
      });
    if (archiveChat !== undefined)
      items.push({
        id: "archive-chat",
        title: "Archive",
        icon: "archivebox",
        onPress: archiveChat,
      });
    if (chatMenu.deleteItem !== null)
      items.push(...androidChatMenuItems([chatMenu.deleteItem], chatMenu.handle));
    return items.length === 0 ? [] : [{ title: "More", icon: "ellipsis.circle", items }];
  }, [linkMenu, takeover, archiveChat, chatMenu.items, chatMenu.deleteItem, chatMenu.handle]);
  const native = useThreadHeaderOptions({
    ...props,
    headerColor: themeVariables["--color-header"],
    chatMenu,
  });
  const { visibleHeaderItems } = native;
  const androidHeaderActions = useMemo<ReadonlyArray<ScreenHeaderAction>>(() => {
    const actions: ScreenHeaderAction[] = [];
    if (computerUseStatus)
      actions.push({
        accessibilityLabel: computerUseStatus.label,
        icon: computerUseStatus.icon,
        selected: computerUseStatus.selected,
        onPress: computerUseStatus.openSettings,
      });
    if (props.onOpenMedia)
      actions.push({
        accessibilityLabel: "Media",
        icon: "photo",
        onPress: props.onOpenMedia,
      });
    if (props.onFindInChat)
      actions.push({
        accessibilityLabel: "Find in chat",
        icon: "magnifyingglass",
        onPress: props.onFindInChat,
      });
    if (uiMode === "discord")
      actions.push({
        accessibilityLabel: "Members",
        icon: "person.2",
        onPress: () =>
          navigation.navigate("ThreadAgents", {
            environmentId: EnvironmentId.make(props.gitControls.environmentId),
            threadId: ThreadId.make(props.gitControls.threadId),
          }),
      });
    if (props.onReturnToThread) {
      actions.push({
        accessibilityLabel: "Return to chat",
        icon: "chevron.left",
        onPress: props.onReturnToThread,
      });
    }
    const filesVisible = props.inspectorMode === "files" && panes.auxiliaryPaneVisible;
    actions.push(
      ...filterThreadHeaderItems<ScreenHeaderAction>(
        [
          [
            "files",
            props.hasThreadCwd
              ? {
                  accessibilityLabel: filesVisible ? "Close files" : "Open files",
                  selected: filesVisible,
                  icon: "folder",
                  onPress: filesVisible ? toggleAuxiliaryPane : props.onOpenFilesInspector,
                }
              : null,
          ],
          [
            "terminal",
            props.hasWorkspaceRoot && props.gitControls.canOpenTerminal
              ? {
                  accessibilityLabel: "Open terminal",
                  icon: "terminal",
                  onPress: () => onOpenTerminal(null),
                }
              : null,
          ],
          [
            "sideChat",
            props.sideChat
              ? {
                  accessibilityLabel: props.sideChat.label,
                  icon: "bubble.left.and.bubble.right",
                  onPress: props.sideChat.onOpen,
                }
              : null,
          ],
        ],
        visibleHeaderItems,
      ),
    );
    if (onMergeBack) {
      actions.push({
        accessibilityLabel: "Merge back to source",
        icon: "arrow.triangle.merge",
        onPress: onMergeBack,
      });
    }
    return actions;
  }, [
    computerUseStatus,
    uiMode,
    navigation,
    props.gitControls.environmentId,
    props.gitControls.threadId,
    props.inspectorMode,
    panes.auxiliaryPaneVisible,
    props.onOpenFilesInspector,
    onOpenTerminal,
    onMergeBack,
    toggleAuxiliaryPane,
    props.onReturnToThread,
    props.hasThreadCwd,
    props.hasWorkspaceRoot,
    props.gitControls.canOpenTerminal,
    props.sideChat,
    props.onOpenMedia,
    props.onFindInChat,
    visibleHeaderItems,
  ]);

  return (
    <>
      <ScreenHeader
        title={privateLabel("Chat", props.gitControls.threadId, props.title)}
        titleContent={
          linkLine === null ? undefined : (
            <LinkedChatHeaderTitle
              title={privateLabel("Chat", props.gitControls.threadId, props.title)}
              linkedLabel={linkLine}
              onOpenLinked={openLinked}
            />
          )
        }
        subtitle={linkLine !== null ? undefined : privacy ? "Details hidden" : props.subtitle}
        menus={Platform.OS === "android" ? androidMenus : undefined}
        sidebar={native.sidebar}
        options={{
          ...native.options,
          headerStyle: hasHarnessTheme
            ? { backgroundColor: themeVariables["--color-header"] }
            : undefined,
          headerTintColor: hasHarnessTheme
            ? themeVariables["--color-header-foreground"]
            : undefined,
          headerTitleStyle: hasHarnessTheme
            ? {
                ...native.options.headerTitleStyle,
                color: themeVariables["--color-header-foreground"],
              }
            : native.options.headerTitleStyle,
          statusBarStyle: themeAppearance === "dark" ? "light" : "dark",
          contentStyle: hasHarnessTheme
            ? { backgroundColor: themeVariables["--color-screen"] }
            : undefined,
        }}
        optionsVersion={native.optionsVersion}
        trailing={
          props.fileInspectorSupported && props.hasThreadCwd ? (
            <ScreenHeaderButton
              accessibilityLabel={
                props.inspectorMode !== null && panes.auxiliaryPaneVisible
                  ? "Hide inspector"
                  : "Show inspector"
              }
              icon="sidebar.right"
              selected={props.inspectorMode !== null && panes.auxiliaryPaneVisible}
              onPress={props.onToggleInspector}
            />
          ) : null
        }
        onBack={layout.usesSplitView ? undefined : returnToList}
        actions={androidHeaderActions}
        hideBottomBorder
      />
      {native.fallback}
      {chatMenu.customSnoozeOpen ? (
        <CustomSnoozeSheet onClose={chatMenu.closeCustomSnooze} onSnooze={chatMenu.snoozeUntil} />
      ) : null}
      {takeover?.picker ? <SubagentTakeoverSheet picker={takeover.picker} /> : null}
    </>
  );
}
