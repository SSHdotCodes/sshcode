import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { usePrivacyLabel, usePrivacyMode } from "../../state/use-privacy-mode";
import { threadHasUnreadOutput } from "../discord/homeMachineModel";
import { useUiMode } from "../discord/useUiMode";
import * as DiscordHaptics from "expo-haptics";
import { threadRowInstanceId, type ThreadRowProviderInstance } from "./thread-provider-instance";
import {
  THREAD_LIST_V2_MONO_FONT as MONO_FONT,
  THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME,
  selectedThreadRowColors,
  getThreadListV2NewBranchMenuTitle,
  getThreadListV2RowAppearance,
  threadListV2AuraFrame,
} from "./thread-list-v2-row-appearance";
import { ThreadRowStateFill } from "./ThreadRowStateFill";
import { RowPressable } from "../../components/RowPressable";
import { CustomSnoozeSheet } from "./CustomSnoozeSheet";
import { appAtomRegistry } from "../../state/atom-registry";
import { preloadPhoneThread } from "../../state/threads";
import { threadArrangementOpenAtom } from "../../state/thread-order";
import type { ThreadMoveDestination } from "./threadOrder";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentThreadSearchMatch } from "@t3tools/client-runtime/state/thread-search";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { resolveSnoozePresets } from "@t3tools/client-runtime/state/thread-settled";
import {
  pendingQuestionLine,
  threadRowPreview,
} from "@t3tools/client-runtime/state/thread-row-preview";
import type { MenuAction } from "@react-native-menu/menu";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
} from "react";
import { Alert, Pressable, StyleSheet, useWindowDimensions, View } from "react-native";
import type { SwipeableMethods } from "react-native-gesture-handler/ReanimatedSwipeable";

import type { ThreadListProvider } from "../../state/thread-list-environments";
import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { ControlPillMenu } from "../../components/ControlPill";
import { ProviderInstanceIcon } from "../../components/ProviderIcon";
import { providerInstanceNameLabel } from "../../lib/providerInstanceName";
import { cn } from "../../lib/cn";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { useEnvironmentScope } from "../../state/session";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";
import { useThreadPr } from "../../state/use-thread-pr";
import type { EnvironmentRuntimeState } from "../../state/remote-runtime-types";
import { useRemoteEnvironmentRuntimeValue } from "../../state/use-remote-environment-registry";
import { useSwipeRowDormant } from "../home/swipe-row-activation";
import { ThreadSwipeable } from "../home/thread-swipe-actions";
import { buildThreadTitleRegenerationMenuItems } from "./thread-title-regeneration-menu";
import { useChatTabRowMenu } from "../chatTabs/ChatTabs";
import {
  presentSessionBoxCached,
  sessionBoxConnectionPresentation,
} from "@t3tools/client-runtime/state/session-boxes";
import type { SessionBoxIconId } from "@t3tools/shared/sessionBoxes";
import { auraLookProps, RowAura, rowAuraBase } from "../sessionAura/RowAura";
import { ChatLookSheet } from "../sessionAura/ChatLookSheet";
import { SessionAvatar } from "../sessionAura/SessionAvatar";
import { SessionBoxPainting } from "../sessionBoxes/SessionBoxTile";
import { auraTextShadow } from "../sessionAura/auraTextShadow";
import { useThreadAppearance } from "../../state/threadAppearance";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { supportsRemoteThreadLinks, threadLinksOf } from "@t3tools/client-runtime/thread-links";
import { useThreadLinkMenu } from "./useThreadLinkMenu";
import {
  autoSettleMenuItem,
  parseAutoSettleMenuId,
  selectAutoSettleOptOut,
} from "./threadChatMenu";
import { useEnvironmentServerConfigValue } from "../../state/entities";

// A row reads only what it shows from its environment's runtime state, so config pushes and
// reconnect steps re-render the list's rows only when one of these values changes.
const selectConnectionState = (state: EnvironmentRuntimeState | null) => state?.connectionState;
const selectRemoteLinksSupported = (state: EnvironmentRuntimeState | null) =>
  supportsRemoteThreadLinks(state?.serverConfig?.environment.capabilities ?? {});

/** The chat's picture at the start of a list row: big enough to read, unlike in the boxes. */
const ROW_PAINTING_SIZE = 38;
const TITLE_STYLE = { lineHeight: 21 } as const;
/** The open chat's own effect, faint: the row is chosen, not in any state. */
const OPEN_ROW_EFFECT_STYLE = { opacity: 0.86 } as const;
import {
  resolveThreadListV2SnoozeMenuSelection,
  threadHasUnseenCompletion,
  resolveThreadListV2Status,
  resolveThreadListV2DisplayStatus,
  resolveThreadListV2RowState,
  resolveThreadListV2SwipeActions,
  threadListV2SwipeResetKey,
  type ThreadListV2Status,
} from "./threadListV2";
import { WorkingStatusIndicator } from "./WorkingStatusIndicator";
import { ThreadRowStatusText } from "./ThreadRowStatusText";
import { useTurnWaitClock, useWorkingRowClock } from "./use-visible-second-clock";
import {
  resolveThreadLastActivityAt,
  resolveThreadWorkingStartedAt,
} from "@t3tools/client-runtime/state/models";
import {
  longRunningStatusForShell,
  quietTurnLabel,
  turnWait,
  turnWaitClock,
  turnWaitLabel,
  type TurnWait,
} from "@t3tools/shared/chatControls";

import { QueuedMessageIcon } from "./queued-message-icon";
import { ThreadSearchMatchExcerpt, ThreadSearchTitleText } from "./thread-search-match";
import { threadReadMenuAction, useThreadReadAction } from "./threadReadActions";
import {
  threadRowAccessibilityActions,
  threadRowAccessibilityLabel,
} from "./threadRowAccessibility";
import { useChatRowDetails, useChatRowLook } from "./useNewChatDashboard";

/**
 * Only working rows tick, and only while the list can be seen. A turn that has shown nothing
 * for a long while reads "Quiet 22m" in grey with a still mark: possibly stuck, possibly a slow
 * silent step, so the label says only what is known (the Mac sidebar does the same).
 */
function WorkingThreadRowStatus(props: {
  readonly startedAt: string | null;
  readonly lastActivityAt: string | null;
  readonly active: boolean;
  readonly selected: boolean;
  readonly detailLine: boolean;
  readonly preview?: string | undefined;
  readonly previewClassName: string;
}) {
  const nowMs = useWorkingRowClock(props.active, props.startedAt, props.lastActivityAt);
  const quietLabel = quietTurnLabel(
    props.lastActivityAt === null ? null : Date.parse(props.lastActivityAt),
    nowMs,
  );
  const quiet = quietLabel !== null;
  return (
    <View className={cn("flex-row items-center gap-1", props.detailLine && "min-w-0 flex-1")}>
      <WorkingStatusIndicator
        active={props.active && !quiet}
        // Selection changes the row's fill, never its state: the open chat stays blue while
        // it works.
        tintColorClassName={
          !quiet
            ? "accent-adaptive-blue-600-400"
            : props.selected
              ? selectedThreadRowColors.mutedIconTintClassName
              : "accent-foreground-muted"
        }
      />
      <ThreadRowStatusText
        className={cn(
          "tabular-nums",
          props.detailLine ? "min-w-0 flex-1 text-[13px] leading-[18px]" : "text-xs",
          !quiet
            ? "text-adaptive-blue-600-400"
            : props.selected
              ? selectedThreadRowColors.mutedForegroundClassName
              : "text-foreground-muted",
        )}
        status={
          quietLabel ??
          longRunningStatusForShell({
            runtimeStatus: "running",
            workingStartedAt: props.startedAt,
            nowMs,
          })
        }
        preview={props.preview}
        previewClassName={props.previewClassName}
      />
    </View>
  );
}

/** A running turn that only waits reads like a chat waiting after its turn: words, no motion. */
function WaitingThreadRowStatus(props: {
  readonly wait: TurnWait;
  readonly active: boolean;
  readonly className: string;
  readonly preview?: string | undefined;
  readonly previewClassName: string;
}) {
  const nowMs = useTurnWaitClock(props.active, props.wait);
  const clock = turnWaitClock(props.wait, nowMs);
  const label = turnWaitLabel(props.wait);
  return (
    <ThreadRowStatusText
      className={cn("tabular-nums", props.className)}
      status={clock === null ? label : `${label} · ${clock}`}
      preview={props.preview}
      previewClassName={props.previewClassName}
    />
  );
}

/**
 * Thread List v2 renders one native list of quiet rounded rows with native swipe and long-press
 * actions. State reads through words on each row's second line and an unread dot; color and
 * motion mean state (one shared glow while working, an amber tint when a chat needs you), never
 * which chat it is.
 */
const STATUS_LABEL_BY_STATUS: Partial<
  Record<ThreadListV2Status | "connecting" | "reconnecting" | "offline", string>
> = {
  connecting: "Connecting",
  reconnecting: "Reconnecting",
  offline: "Offline",
  approval: "Approval",
  input: "Input",
  working: "Working",
  waiting: "Waiting",
  failed: "Failed",
  limited: "Limited",
};

// Settlement keeps history reachable; Archive remains a separate action.
const ARCHIVE_MENU_ACTION: MenuAction = {
  id: "archive",
  title: "Archive",
  image: "archivebox",
};
const DELETE_MENU_ACTION: MenuAction = {
  id: "delete",
  title: "Delete",
  image: "trash",
  attributes: { destructive: true },
};
const WAKE_MENU_ACTION: MenuAction = { id: "unsnooze", title: "Wake chat", image: "clock" };
const CHANGE_LOOK_MENU_ACTION: MenuAction = {
  id: "change-look",
  title: "Change look…",
  image: "paintpalette",
};

/** A small dim label over the pinned chats and over the rest; no pin glyphs on the rows. */
export const ThreadListV2SectionLabel = memo(function ThreadListV2SectionLabel(props: {
  readonly label: string;
  readonly pane?: "screen" | "sidebar";
}) {
  const sidebarPane = props.pane === "sidebar";
  return (
    <View
      accessibilityRole="header"
      className={cn("h-[30px] justify-end pb-1.5", sidebarPane ? "pl-2.5" : "pl-[18px]")}
    >
      <Text
        className={cn(
          "text-xs font-t3-semibold",
          sidebarPane ? "text-drawer-foreground-muted" : "text-foreground-tertiary",
        )}
      >
        {props.label}
      </Text>
    </View>
  );
});

/** Snoozed and settled history close the list as plain rows: a label, its count, a chevron. */
export const ThreadListV2SnoozedShelfHeader = memo(function ThreadListV2SnoozedShelfHeader(props: {
  readonly count: number;
  readonly label?: "Snoozed" | "Settled";
  readonly disabled?: boolean;
  readonly expanded: boolean;
  /** The search forced the rows open: render a plain section label with no
      toggle, so a tap cannot flip the saved preference without any visible
      effect. */
  readonly searchExpanded?: boolean;
  readonly onToggle: () => void;
  readonly pane?: "screen" | "sidebar";
}) {
  const sidebarPane = props.pane === "sidebar";
  const label = props.label ?? "Snoozed";
  const searchExpanded = props.searchExpanded === true;
  return (
    <Pressable
      accessibilityHint={
        searchExpanded
          ? undefined
          : `${props.expanded ? "Collapses" : "Expands"} the ${label.toLowerCase()} chats.`
      }
      accessibilityLabel={`${props.count} ${label.toLowerCase()} ${props.count === 1 ? "chat" : "chats"}`}
      accessibilityRole={searchExpanded ? "header" : "button"}
      accessibilityState={
        searchExpanded ? undefined : { disabled: props.disabled, expanded: props.expanded }
      }
      // A 44 pt band: the label is the only way to open settled history, so the whole band
      // takes the tap. Its text lines up with the titles of the rows above.
      className={cn(
        "mt-0.5 min-h-[44px] flex-row items-center justify-between",
        sidebarPane ? "pl-2.5 pr-3" : "pl-[18px] pr-5",
      )}
      disabled={props.disabled || searchExpanded}
      onPress={props.onToggle}
      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
    >
      <Text
        className={cn(
          "text-[13.5px] font-t3-medium",
          sidebarPane ? "text-drawer-foreground-muted" : "text-foreground-tertiary",
        )}
      >
        {label}
        <Text className={sidebarPane ? "text-drawer-foreground-muted" : "text-foreground-muted"}>
          {`  ${props.count}`}
        </Text>
      </Text>
      {searchExpanded ? null : (
        <SymbolView
          name="chevron.right"
          size={11}
          tintColorClassName={sidebarPane ? "accent-drawer-foreground-muted" : "accent-icon-muted"}
          type="monochrome"
          style={{ transform: [{ rotate: props.expanded ? "90deg" : "0deg" }] }}
        />
      )}
    </Pressable>
  );
});

/** A small blue dot before the title of a chat with a reply the user has not opened yet. */
function UnreadDot() {
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className="mr-2 rounded-full bg-adaptive-blue-600-400"
      style={UNREAD_DOT_STYLE}
    />
  );
}
const UNREAD_DOT_STYLE = { width: 7, height: 7 } as const;

const PENDING_TASK_MENU_ACTIONS: MenuAction[] = [
  { id: "delete", title: "Delete", image: "trash", attributes: { destructive: true } },
];

const DRAFT_TASK_MENU_ACTIONS: MenuAction[] = [
  { id: "delete", title: "Discard", image: "trash", attributes: { destructive: true } },
];

/**
 * Unsent work, in the same idiom as a thread row: it is work the user wrote,
 * so it reads like the thread it will become. The second line says what
 * happens next: "Sends when you reconnect" stays uncolored because nothing is
 * asked of the user; "Draft" takes the amber the web sidebar uses for drafts,
 * because this one waits on the user.
 */
export const ThreadListV2PendingRow = memo(function ThreadListV2PendingRow(props: {
  readonly pendingTask: PendingNewTask;
  readonly pane?: "screen" | "sidebar";
  readonly onSelectPendingTask: (pendingTask: PendingNewTask) => void;
  readonly onDeletePendingTask: (pendingTask: PendingNewTask) => void;
}) {
  const { pendingTask, onSelectPendingTask, onDeletePendingTask } = props;
  const sidebarPane = props.pane === "sidebar";
  const isDraft = pendingTask.kind === "draft";
  const theme = useUniwindTheme();
  const rowAppearance = getThreadListV2RowAppearance(theme, sidebarPane, false);

  const handleMenuAction = useCallback(
    ({ nativeEvent }: { readonly nativeEvent: { readonly event: string } }) => {
      if (nativeEvent.event === "delete") onDeletePendingTask(pendingTask);
    },
    [onDeletePendingTask, pendingTask],
  );

  const rowContent = (
    <View className="flex-row items-center gap-3">
      {/* Stands where a chat's picture does, so unsent work lines up with the chats around it. */}
      <View
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        className="items-center justify-center bg-subtle"
        style={PENDING_TILE_STYLE}
      >
        <SymbolView
          name={isDraft ? "square.and.pencil" : "arrow.up"}
          size={16}
          tintColorClassName={isDraft ? "accent-adaptive-amber-700-300" : "accent-icon-muted"}
          type="monochrome"
        />
      </View>
      <View className="min-w-0 flex-1">
        {/* One line, unlike the two a thread row allows: a queued title is
            derived from the whole prompt rather than written as a title, so a
            second title line is usually a stray word or emoji rather than meaning. */}
        <Text
          className={cn("text-base font-t3-medium", rowAppearance.foregroundClassName)}
          numberOfLines={1}
          style={TITLE_STYLE}
        >
          {pendingTask.title}
        </Text>
        <Text
          className={cn(
            "mt-px text-[13px] leading-[18px]",
            isDraft ? "text-adaptive-amber-700-300" : rowAppearance.mutedForegroundClassName,
          )}
          numberOfLines={1}
        >
          {isDraft ? "Draft" : "Sends when you reconnect"}
        </Text>
      </View>
    </View>
  );

  return (
    <View style={rowAppearance.swipeContainerStyle}>
      <ControlPillMenu
        actions={isDraft ? DRAFT_TASK_MENU_ACTIONS : PENDING_TASK_MENU_ACTIONS}
        onPressAction={handleMenuAction}
        shouldOpenOnLongPress
      >
        <RowPressable
          accessibilityHint={
            isDraft
              ? "Opens the draft"
              : "Sends when the environment reconnects. Opens it for editing"
          }
          accessibilityLabel={pendingTask.title}
          accessibilityRole="button"
          key={pendingTask.key}
          className={rowAppearance.className}
          interactionClassName={rowAppearance.interactionClassName}
          onPress={() => onSelectPendingTask(pendingTask)}
          style={rowAppearance.cardStyle}
        >
          {sidebarPane ? (
            rowContent
          ) : (
            <View className={THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME}>{rowContent}</View>
          )}
        </RowPressable>
      </ControlPillMenu>
    </View>
  );
});

const PENDING_TILE_STYLE = {
  width: ROW_PAINTING_SIZE,
  height: ROW_PAINTING_SIZE,
  borderRadius: 10,
  borderCurve: "continuous",
} as const;

/** The minute snooze presets are computed for; a row refreshes them when this moves. */
function currentSnoozePresetMinute(): string {
  return new Date().toISOString().slice(0, 16);
}

function linkMenuActions(
  items: ReadonlyArray<import("./useThreadLinkMenu").ThreadLinkMenuItem>,
): MenuAction[] {
  return items.map((item) => ({
    id: item.id,
    title: item.label,
    image: item.icon,
    attributes: item.destructive ? { destructive: true } : undefined,
    ...(item.items ? { subactions: linkMenuActions(item.items) } : {}),
  }));
}

export const ThreadListV2Row = memo(function ThreadListV2Row(props: {
  readonly readOnly?: boolean;
  readonly thread: EnvironmentThreadShell;
  /** The row's painting, picked against the other rows; the thread id picks one without it. */
  readonly face?: SessionBoxIconId | undefined;
  /** A message for this thread is waiting in the outbox. */
  readonly hasQueuedMessages?: boolean;
  /** Snoozed-shelf row: shows its wake time and offers Wake. */
  readonly snoozed?: boolean;
  readonly settled?: boolean;
  readonly settlementSupported?: boolean;
  readonly onSettleThread?: (thread: EnvironmentThreadShell) => void;
  readonly onUnsettleThread?: (thread: EnvironmentThreadShell) => void;
  /** Turns this chat's automatic settlement on or off; absent leaves Auto-settle out. */
  readonly onSetThreadAutoSettle?: (thread: EnvironmentThreadShell, enabled: boolean) => void;
  /** Pinned-block row: shows the pin glyph and offers Unpin. */
  readonly pinned?: boolean;
  /** Replaces the trailing time with what the chat is waiting on. */
  readonly longRunningStatus?: string | null;
  /** Preformatted against the parent minute tick so this memoized row's
      countdown keeps moving. */
  readonly snoozeWakeLabelText?: string;
  /** Preformatted against the parent clock (the latest activity the list
      sorts by). Blank while a status label or the wake countdown owns that
      slot. Precomputed per row — not via the list's extraData — so the minute
      tick re-renders only rows whose displayed text moved. */
  readonly timeLabel: string;
  /** Keep the environment's provider array stable across unrelated list updates. */
  readonly providers: ReadonlyArray<ThreadListProvider> | undefined;
  readonly providerInstance: ThreadRowProviderInstance | null;
  /** Hosting surface. "screen" (default) renders the compact Home idiom:
      flat edge-to-edge rows on the screen background with inset hairlines.
      "sidebar" renders the iPad split-view idiom: rounded rows blending
      into the drawer surface, selection filled with the accent color —
      matching the v1 sidebar rows. */
  readonly pane?: "screen" | "sidebar";
  /** Highlights the thread open in the detail pane (iPad split view). The
      compact Home list never sets it — phones navigate away on select. */
  readonly selected?: boolean;
  /** Override for narrow panes (iPad sidebar); defaults to window width. */
  readonly fullSwipeWidth?: number;
  readonly onOpenBeside?: ((thread: EnvironmentThreadShell) => void) | undefined;
  readonly onSelectThread: (thread: EnvironmentThreadShell) => void;
  readonly onDeleteThread: (thread: EnvironmentThreadShell) => void;
  readonly onNewThreadOnBranch: (thread: EnvironmentThreadShell) => void;
  readonly onRenameThread: (thread: EnvironmentThreadShell) => void;
  readonly onRegenerateThreadTitle: (thread: EnvironmentThreadShell) => void;
  readonly onSnoozeThread: (thread: EnvironmentThreadShell, snoozedUntil: string) => void;
  readonly onUnsnoozeThread: (thread: EnvironmentThreadShell) => void;
  readonly onArchiveThread: (thread: EnvironmentThreadShell) => void;
  readonly onPinThread: (thread: EnvironmentThreadShell) => void;
  readonly onUnpinThread: (thread: EnvironmentThreadShell) => void;
  /** False on servers that predate thread.snooze/unsnooze. */
  readonly snoozeSupported: boolean;
  /** False on servers that predate thread.pin/unpin. */
  readonly pinningSupported: boolean;
  /** False on servers that predate thread title regeneration. */
  readonly titleRegenerationSupported: boolean;
  /** Server supports reordering this row's pinned block. */
  readonly reorderSupported?: boolean;
  readonly onMoveThread?: (
    thread: EnvironmentThreadShell,
    direction: ThreadMoveDestination,
  ) => void;
  /** Position flags within the pinned block so the menu disables the move
      that would fall off the end of it. */
  readonly canMoveUp?: boolean;
  readonly canMoveDown?: boolean;
  readonly onSwipeableWillOpen: (methods: SwipeableMethods) => void;
  readonly onSwipeableClose: (methods: SwipeableMethods) => void;
  /** List key checked against the Home swipe row activation. */
  readonly activationKey?: string;
  readonly searchMatch?: EnvironmentThreadSearchMatch;
  readonly searchQuery?: string;
  readonly simultaneousSwipeGesture?: ComponentProps<typeof ThreadSwipeable>["simultaneousWith"];
}) {
  const privateLabel = usePrivacyLabel();
  const privacy = usePrivacyMode();
  const displayTitle = privateLabel("Chat", props.thread.id, props.thread.title);
  const searchTitle =
    privacy || !props.searchQuery ? (
      displayTitle
    ) : (
      <ThreadSearchTitleText
        title={displayTitle}
        query={props.searchQuery}
        correction={props.searchMatch?.titleCorrection}
      />
    );
  const [uiMode] = useUiMode();
  const discord = uiMode === "discord";
  const { width: windowWidth } = useWindowDimensions();
  const {
    thread,
    onSelectThread,
    onDeleteThread,
    onRenameThread,
    onRegenerateThreadTitle,
    onNewThreadOnBranch,
    onSnoozeThread,
    onUnsnoozeThread,
    onArchiveThread,
    onPinThread,
    onUnpinThread,
    onMoveThread,
  } = props;
  const snoozedRow = props.snoozed === true;
  const pinnedRow = props.pinned === true;
  const dormant = useSwipeRowDormant(props.activationKey);

  const providerIconUrl = useMemo(
    () =>
      props.providers?.find(
        (candidate) => candidate.instanceId === threadRowInstanceId(props.providers, thread),
      )?.iconUrl,
    [thread, props.providers],
  );

  const providerInstance = props.providerInstance;
  const providerNameLabel = providerInstance
    ? providerInstanceNameLabel({
        provider: providerInstance.driverKind,
        iconUrl: providerIconUrl,
        displayName: providerInstance.displayName,
        showBadge: providerInstance.showBadge,
      })
    : null;
  const threadPr = useThreadPr(thread);
  // Settings › Appearance › Chat rows turns each extra off on this device.
  const [rowDetails] = useChatRowDetails();
  const pr = rowDetails.pullRequest ? threadPr : null;

  const theme = useUniwindTheme();
  const sidebarPane = props.pane === "sidebar";
  const selected = props.selected === true;
  const dark = useAppearancePreferences().themeAppearance === "dark";
  const rowAppearance = getThreadListV2RowAppearance(theme, sidebarPane, selected, dark);

  const connectionState = useRemoteEnvironmentRuntimeValue(
    thread.environmentId,
    selectConnectionState,
  );
  const remoteLinksSupported = useRemoteEnvironmentRuntimeValue(
    thread.environmentId,
    selectRemoteLinksSupported,
  );
  const status = resolveThreadListV2DisplayStatus(
    resolveThreadListV2Status(thread),
    connectionState,
    props.longRunningStatus,
  );
  // A turn that only waits (a sleep, or other chats) keeps a working chat's actions but none of
  // its motion: no glow, live effect or spinner.
  const runWait = status === "working" ? turnWait(thread.source) : null;
  const moving = status === "working" && runWait === null;
  // The unread dot marks a completion the user has not opened yet, sourced
  // from the server-side visited watermark so checking a thread on any device
  // clears it everywhere.
  const isUnread = discord
    ? threadHasUnreadOutput(thread)
    : status === "ready" && threadHasUnseenCompletion(thread);
  // The chat's painting, as in the boxes: its topic face and what it is doing now. Only the
  // pictures are read, so the clock doesn't matter and the cached object is reused.
  const paint = useMemo(
    () =>
      sessionBoxConnectionPresentation(
        presentSessionBoxCached(thread, { now: 0, unseen: isUnread, face: props.face }),
        connectionState,
      ),
    [thread, isUnread, props.face, connectionState],
  );
  // The chat's look (picture and animated background), stored for it and never seen by agents.
  const appearance = useThreadAppearance(thread.environmentId, thread.id);
  const auraBase = rowAuraBase(thread, paint);
  const [rowLook] = useChatRowLook();
  // Settings › Appearance › Chat rows › Chat backgrounds. Off: no glow or tint anywhere, and
  // state reads from the words and the unread dot alone.
  const backgrounds = !discord && rowLook !== "classic";
  const showAura = backgrounds && auraBase !== undefined;
  const auraFrame = threadListV2AuraFrame(sidebarPane);
  const auraSurface = rowAppearance.surfaceColor;
  const pictureKind = appearance.picture.kind;
  const {
    effectSetting,
    color: lookColor,
    tuning,
    picture: lookPicture,
    showEmblem,
  } = auraLookProps(appearance);
  // Rebuilt only when a value changes, so the memoized aura doesn't re-render.
  const rowAuraLook = useMemo(
    () => ({ effectSetting, color: lookColor, picture: lookPicture, showEmblem, tuning }),
    [effectSetting, lookColor, lookPicture, showEmblem, tuning],
  );
  // Color and motion in the list mean state, never which chat it is: a chat's own effect shows
  // only on the open chat (the selected row of the two-column layout), faint, at the right.
  const auraLive = showAura && sidebarPane && selected;
  const rowAura = auraLive ? (
    <View pointerEvents="none" style={[StyleSheet.absoluteFill, OPEN_ROW_EFFECT_STYLE]}>
      <RowAura
        base={auraBase}
        seed={thread.id}
        look={rowAuraLook}
        surface={auraSurface}
        radius={auraFrame.radius}
        active={!dormant && moving}
        style={auraFrame.inset}
      />
    </View>
  ) : null;
  // A real picture (found logo or upload) wins; otherwise the chat's painting. A chat set to no
  // picture shows neither; with chat backgrounds off the original paintings stay.
  const rowPicture =
    !rowDetails.picture || pictureKind === "none" ? null : rowAuraLook.picture &&
      rowLook !== "classic" ? (
      <SessionAvatar picture={rowAuraLook.picture} size={ROW_PAINTING_SIZE} dark={dark} />
    ) : (
      <SessionBoxPainting box={paint} size={ROW_PAINTING_SIZE} />
    );
  const glassShadow = auraLive ? auraTextShadow(dark) : undefined;
  // The row's second line: what a working agent last said (or the kind of step it is on),
  // else how its latest reply opens. Private mode hides titles, so it hides these words too.
  const questionId =
    !privacy &&
    rowDetails.preview &&
    thread.hasPendingUserInput &&
    status === "input" &&
    !props.searchMatch
      ? thread.source.pendingRuntimeRequest?.id
      : undefined;
  const {
    data: requests,
    refresh: refreshRequests,
    isPending: readingRequests,
  } = useEnvironmentQuery(
    useMemo(
      () =>
        questionId
          ? serverEnvironment.needsYou({ environmentId: thread.environmentId, input: {} })
          : null,
      [thread.environmentId, questionId],
    ),
  );
  const question = pendingQuestionLine(requests?.items, thread.id, questionId);
  // The shared query may already be mounted for another chat. Revalidate a
  // cache miss once for a new request, never on every token or reconnect.
  const checkedQuestion = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (
      !questionId ||
      question ||
      !requests ||
      readingRequests ||
      checkedQuestion.current === questionId
    )
      return;
    checkedQuestion.current = questionId;
    refreshRequests();
  }, [questionId, question, requests, readingRequests, refreshRequests]);
  const replyPreview = thread.source.replyPreview;
  const preview = useMemo(
    () =>
      privacy || !rowDetails.preview
        ? null
        : threadRowPreview({
            stepText: question ?? (paint.activity !== null ? paint.status : null),
            asking: !!question || paint.tone === "asking",
            replyPreview,
          }),
    [
      privacy,
      rowDetails.preview,
      question,
      paint.activity,
      paint.status,
      paint.tone,
      replyPreview,
    ],
  );
  const statusLabel = STATUS_LABEL_BY_STATUS[status];
  const disconnected = status === "connecting" || status === "reconnecting" || status === "offline";
  const needsYou =
    !disconnected &&
    (status === "approval" || status === "input" || props.longRunningStatus === "Needs you");
  const waitingLabel = privacy ? null : props.longRunningStatus;
  // A live monitor update or subagent count supersedes the lead's old reply.
  const showingBackgroundProgress =
    waitingLabel &&
    thread.pendingBackgroundTasks.some(
      (task) => task.kind === "monitor" || (task.kind === "subagent" && !task.held),
    );
  const rowStatusText = disconnected
    ? statusLabel
    : needsYou
      ? "Needs you"
      : (waitingLabel ?? statusLabel);
  const snoozeWakeLabelText = snoozedRow ? props.snoozeWakeLabelText : undefined;
  // The timestamp is precomputed on the list item (the same stamp the list
  // sorts by) so a minute tick only re-renders rows that draw it.
  const timeLabel = props.timeLabel;
  // One shared glow on every working row and one amber tint on every row that needs the user;
  // the open row keeps its neutral fill instead of the tint.
  const rowState = resolveThreadListV2RowState({
    backgrounds,
    disconnected,
    working: moving,
    needsYou,
    selected,
  });
  const rowBackground =
    rowState !== null || rowAura !== null ? (
      <>
        {rowState === null ? null : (
          <ThreadRowStateFill state={rowState} active={!dormant} dark={dark} />
        )}
        {rowAura}
      </>
    ) : null;

  const handleDelete = useCallback(() => onDeleteThread(thread), [onDeleteThread, thread]);
  const handleRename = useCallback(() => {
    if (!privacy) onRenameThread(thread);
  }, [privacy, onRenameThread, thread]);
  const canOperateThread = useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope);
  const changeReadState = useThreadReadAction();
  const lastVisitedAt = thread.lastVisitedAt;
  const readMenuAction = useMemo(
    () => threadReadMenuAction({ lastVisitedAt }, isUnread),
    [isUnread, lastVisitedAt],
  );
  const handleRegenerateTitle = useCallback(
    () => onRegenerateThreadTitle(thread),
    [onRegenerateThreadTitle, thread],
  );
  const [customSnoozeOpen, setCustomSnoozeOpen] = useState(false);
  const [lookOpen, setLookOpen] = useState(false);
  // A recycled cell reassigns this mounted row to a different thread without
  // remounting it, and the render closure stops running while list equality
  // says the item is unchanged — so any row-local UI state must be dismissed
  // when the identity under it changes. Without this, a custom snooze sheet
  // opened for one thread survives the thread's removal/reorder and its
  // submit snoozes whichever thread the cell was reassigned to. (ThreadSwipeable
  // enforces the same contract on the swipe layer with its resetKey.)
  const rowIdentity = `${thread.environmentId}:${thread.id}`;
  const [boundIdentity, setBoundIdentity] = useState(rowIdentity);
  if (boundIdentity !== rowIdentity) {
    setBoundIdentity(rowIdentity);
    setCustomSnoozeOpen(false);
    setLookOpen(false);
  }
  const handleSnooze = useCallback(
    (snoozedUntil: string) => onSnoozeThread(thread, snoozedUntil),
    [onSnoozeThread, thread],
  );
  const handleUnsnooze = useCallback(() => onUnsnoozeThread(thread), [onUnsnoozeThread, thread]);
  const handlePin = useCallback(() => onPinThread(thread), [onPinThread, thread]);
  const handleUnpin = useCallback(() => onUnpinThread(thread), [onUnpinThread, thread]);
  const handleMoveUp = useCallback(() => onMoveThread?.(thread, "up"), [onMoveThread, thread]);
  const handleMoveDown = useCallback(() => onMoveThread?.(thread, "down"), [onMoveThread, thread]);
  const handleSettle = useCallback(
    () => props.onSettleThread?.(thread),
    [props.onSettleThread, thread],
  );
  const handleUnsettle = useCallback(
    () => props.onUnsettleThread?.(thread),
    [props.onUnsettleThread, thread],
  );
  const handleArchive = useCallback(() => onArchiveThread(thread), [onArchiveThread, thread]);
  const autoSettleSupported = useEnvironmentServerConfigValue(
    thread.environmentId,
    selectAutoSettleOptOut,
  );
  const autoSettleEnabled = thread.autoSettleDisabledAt == null;
  const onSetThreadAutoSettle = props.onSetThreadAutoSettle;
  // A setting with its choice checked, as on the Mac; it sits with Settle.
  const autoSettleMenuAction = useMemo<MenuAction | null>(() => {
    if (!autoSettleSupported || onSetThreadAutoSettle === undefined) return null;
    const item = autoSettleMenuItem(autoSettleEnabled);
    return {
      id: item.id,
      title: item.label,
      image: item.icon,
      subactions: (item.items ?? []).map((choice) => ({
        id: choice.id,
        title: choice.label,
        state: choice.checked ? ("on" as const) : ("off" as const),
      })),
    };
  }, [autoSettleEnabled, autoSettleSupported, onSetThreadAutoSettle]);

  const swipeActions = resolveThreadListV2SwipeActions({
    settlementSupported: props.settlementSupported,
    settled: props.settled,
    snoozeSupported: props.snoozeSupported,
    snoozed: snoozedRow,
  });
  // Snooze presets ("In 1 hour · 7:15 PM") refresh when a finger lands on the row or one of
  // its menus starts opening. A list-wide minute tick used to re-render every mounted row and
  // rebuild its native menu, which froze the UI thread for a few hundred milliseconds.
  const [snoozePresetMinute, setSnoozePresetMinute] = useState(currentSnoozePresetMinute);
  const refreshSnoozePresets = useCallback(
    () => setSnoozePresetMinute(currentSnoozePresetMinute()),
    [],
  );
  const snoozePresets = useMemo(
    () => (swipeActions.secondary === "snooze" ? resolveSnoozePresets(new Date()) : ([] as const)),
    [snoozePresetMinute, swipeActions.secondary],
  );
  const snoozePresetActions = useMemo<MenuAction[]>(
    () => [
      ...snoozePresets.map((preset) => ({
        id: `snooze:${preset.id}`,
        title: preset.label,
        subtitle: preset.whenLabel,
      })),
      { id: "snooze:custom", title: "Custom…" },
    ],
    [snoozePresets],
  );
  // Only the pinned block keeps a manual arrangement; everything else orders
  // itself by activity.
  const arrangementMenuItems = useMemo<MenuAction[]>(
    () => [
      ...(pinnedRow && props.reorderSupported === true
        ? [
            { id: "arrange", title: "Arrange chats…", image: "line.3.horizontal" },
            {
              id: "move-up",
              title: "Move up",
              image: "arrow.up",
              attributes: { disabled: props.canMoveUp !== true },
            } satisfies MenuAction,
            {
              id: "move-down",
              title: "Move down",
              image: "arrow.down",
              attributes: { disabled: props.canMoveDown !== true },
            } satisfies MenuAction,
          ]
        : []),
      ...(props.pinningSupported
        ? [
            thread.pinnedAt != null
              ? { id: "unpin", title: "Unpin", image: "pin.slash" }
              : { id: "pin", title: "Pin", image: "pin" },
          ]
        : []),
    ],
    [
      pinnedRow,
      props.canMoveDown,
      props.canMoveUp,
      props.reorderSupported,
      props.pinningSupported,
      thread.pinnedAt,
    ],
  );
  const titleMenuItems = useMemo<MenuAction[]>(
    () => [
      { id: "rename", title: "Rename", image: "square.and.pencil" },
      ...buildThreadTitleRegenerationMenuItems({
        supported: props.titleRegenerationSupported,
        isRegenerating: thread.titleRegeneration != null,
      }),
    ],
    [props.titleRegenerationSupported, thread.titleRegeneration],
  );
  const openBeside = selected || privacy ? undefined : props.onOpenBeside;
  const canChangeLook = appearance.canEdit && !discord;
  const chatTabMenu = useChatTabRowMenu(thread);
  const linkMenu = useThreadLinkMenu(thread, onSelectThread);
  const linkMenuActionList = useMemo<MenuAction[]>(
    () => linkMenuActions(linkMenu.items),
    [linkMenu.items],
  );
  const menuActions = useMemo<MenuAction[]>(
    () => [
      ...(openBeside
        ? [{ id: "open-beside", title: "Open beside current chat", image: "rectangle.split.2x1" }]
        : []),
      ...(readMenuAction ? [readMenuAction] : []),
      ...(thread.branch
        ? [
            {
              id: "new-thread-on-branch",
              title: getThreadListV2NewBranchMenuTitle(thread.branch),
              image: "square.and.pencil",
            },
          ]
        : []),
      { id: "copy-thread-id", title: "Copy chat ID", image: "doc.on.doc" },
      ...(canChangeLook ? [CHANGE_LOOK_MENU_ACTION] : []),
      ...linkMenuActionList,
      ...(snoozedRow
        ? [WAKE_MENU_ACTION]
        : [
            ...(props.settlementSupported
              ? [
                  {
                    id: props.settled ? "unsettle" : "settle",
                    title: props.settled ? "Un-settle" : "Settle",
                    image: props.settled ? "arrow.uturn.backward" : "checkmark",
                  },
                ]
              : []),
          ]),
      ...(autoSettleMenuAction === null ? [] : [autoSettleMenuAction]),
      ...(!snoozedRow ? [ARCHIVE_MENU_ACTION] : []),
      ...(snoozedRow
        ? []
        : [
            ...(swipeActions.secondary === "snooze"
              ? [
                  {
                    id: "snooze",
                    title: "Snooze",
                    image: "clock",
                    subactions: snoozePresetActions,
                  } satisfies MenuAction,
                ]
              : []),
            ...arrangementMenuItems,
          ]),
      ...(chatTabMenu.action === null ? [] : [chatTabMenu.action]),
      ...titleMenuItems,
      DELETE_MENU_ACTION,
    ],
    [
      readMenuAction,
      openBeside,
      autoSettleMenuAction,
      canChangeLook,
      linkMenuActionList,
      chatTabMenu.action,
      arrangementMenuItems,
      props.settlementSupported,
      props.settled,
      snoozePresetActions,
      snoozedRow,
      swipeActions.secondary,
      thread.branch,
      titleMenuItems,
    ],
  );
  const handleMenuAction = useCallback(
    ({ nativeEvent }: { readonly nativeEvent: { readonly event: string } }) => {
      if (nativeEvent.event === "mark-read" || nativeEvent.event === "mark-unread") {
        void changeReadState(thread, nativeEvent.event);
        return;
      }
      if (nativeEvent.event === "open-beside") {
        openBeside?.(thread);
        return;
      }
      if (chatTabMenu.handle(nativeEvent.event)) return;
      const autoSettle = parseAutoSettleMenuId(nativeEvent.event);
      if (autoSettle !== null) {
        if (autoSettle !== autoSettleEnabled) onSetThreadAutoSettle?.(thread, autoSettle);
        return;
      }
      if (linkMenu.handle(nativeEvent.event)) return;
      if (nativeEvent.event === "new-thread-on-branch") onNewThreadOnBranch(thread);
      if (nativeEvent.event === "unsnooze") handleUnsnooze();
      if (nativeEvent.event === "pin") handlePin();
      if (nativeEvent.event === "unpin") handleUnpin();
      if (nativeEvent.event === "arrange") appAtomRegistry.set(threadArrangementOpenAtom, true);
      if (nativeEvent.event === "move-up") handleMoveUp();
      if (nativeEvent.event === "move-down") handleMoveDown();
      if (nativeEvent.event === "archive") handleArchive();
      if (nativeEvent.event === "settle") handleSettle();
      if (nativeEvent.event === "unsettle") handleUnsettle();
      if (nativeEvent.event === "rename") handleRename();
      if (nativeEvent.event === "regenerate-title") handleRegenerateTitle();
      if (nativeEvent.event === "change-look") setLookOpen(true);
      if (nativeEvent.event === "copy-thread-id") {
        copyTextWithHaptic(thread.id, { target: "thread-id" });
      }
      if (nativeEvent.event === "delete") handleDelete();
      if (nativeEvent.event === "snooze:custom") {
        setCustomSnoozeOpen(true);
        return;
      }
      const snoozeSelection = resolveThreadListV2SnoozeMenuSelection({
        event: nativeEvent.event,
        displayedPresets: snoozePresets,
        now: new Date(),
      });
      if (snoozeSelection._tag === "selected") {
        handleSnooze(snoozeSelection.preset.snoozedUntil);
      } else if (snoozeSelection._tag === "expired") {
        Alert.alert("Could not snooze chat", "That snooze time has passed. Choose another time.");
      }
    },
    [
      changeReadState,
      autoSettleEnabled,
      onSetThreadAutoSettle,
      openBeside,
      linkMenu,
      chatTabMenu,
      onNewThreadOnBranch,
      thread,
      handleArchive,
      handleSettle,
      handleUnsettle,
      handleDelete,
      handleRegenerateTitle,
      handleRename,
      handleMoveDown,
      handleMoveUp,
      handlePin,
      handleSnooze,
      handleUnpin,
      handleUnsnooze,
      setCustomSnoozeOpen,
      setLookOpen,
      snoozePresets,
    ],
  );
  const primaryAction = useMemo(
    () =>
      swipeActions.primary === "unsnooze"
        ? {
            accessibilityLabel: `Wake ${displayTitle} now`,
            icon: "clock" as const,
            label: "Wake",
            onPress: handleUnsnooze,
          }
        : swipeActions.primary === "settle"
          ? {
              accessibilityLabel: `Settle ${displayTitle}`,
              icon: "checkmark" as const,
              label: "Settle",
              onPress: handleSettle,
            }
          : swipeActions.primary === "unsettle"
            ? {
                accessibilityLabel: `Un-settle ${displayTitle}`,
                icon: "arrow.uturn.backward" as const,
                label: "Un-settle",
                onPress: handleUnsettle,
              }
            : {
                accessibilityLabel: `Archive ${displayTitle}`,
                icon: "archivebox" as const,
                label: "Archive",
                onPress: handleArchive,
              },
    [
      handleArchive,
      handleSettle,
      handleUnsettle,
      handleUnsnooze,
      swipeActions.primary,
      displayTitle,
    ],
  );
  const secondaryAction = useMemo(
    () =>
      swipeActions.secondary === "snooze"
        ? {
            accessibilityLabel: `Choose when to snooze ${displayTitle}`,
            icon: "clock" as const,
            label: "Snooze",
            menu: {
              actions: snoozePresetActions,
              onPressAction: handleMenuAction,
              onOpen: refreshSnoozePresets,
              title: "Snooze until",
            },
            onPress: () => undefined,
          }
        : null,
    [
      handleMenuAction,
      refreshSnoozePresets,
      snoozePresetActions,
      swipeActions.secondary,
      displayTitle,
    ],
  );
  const accessibilityActions = useMemo(
    () => threadRowAccessibilityActions(menuActions, canOperateThread),
    [canOperateThread, menuActions],
  );

  const trailingTextClassName = selected
    ? selectedThreadRowColors.foregroundClassName
    : rowAppearance.tertiaryForegroundClassName;
  // Every row draws at full strength; status labels and the unread dot carry
  // state. Sidebar rows use navigation foregrounds on their active and idle
  // surfaces.
  const child = thread.lineage.relationshipToParent === "subagent";
  const linkedCount = threadLinksOf(thread).filter(
    (link) => remoteLinksSupported || link.remote === undefined,
  ).length;
  const linked = linkedCount > 0;
  const needsCount =
    Number(thread.hasPendingApprovals) + Number(thread.hasPendingUserInput) ||
    (thread.pendingSubagentRequest != null || status === "failed" || status === "limited" ? 1 : 0);
  const statusOnDetailLine = !props.searchQuery?.trim() && !props.searchMatch;
  const previewClassName = selected
    ? selectedThreadRowColors.mutedForegroundClassName
    : rowAppearance.mutedForegroundClassName;
  const rowError = status === "failed" || status === "limited" ? thread.runtime?.lastError : null;
  // State hues survive selection: the open chat that needs you stays amber, the one that
  // failed stays red. Only the neutral words take the selected row's colors.
  const statusClassName = cn(
    needsYou ? "text-adaptive-amber-700-400" : trailingTextClassName,
    statusOnDetailLine ? "min-w-0 flex-1 text-[13px] leading-[18px]" : "text-xs tabular-nums",
  );
  const rowStatus =
    snoozeWakeLabelText !== undefined ? null : runWait !== null ? (
      <WaitingThreadRowStatus
        wait={runWait}
        active={!dormant}
        className={statusClassName}
        preview={statusOnDetailLine ? preview?.text : undefined}
        previewClassName={previewClassName}
      />
    ) : status === "working" ? (
      <WorkingThreadRowStatus
        startedAt={resolveThreadWorkingStartedAt(thread)}
        lastActivityAt={resolveThreadLastActivityAt(thread)}
        active={!dormant}
        selected={selected}
        detailLine={statusOnDetailLine}
        preview={statusOnDetailLine ? preview?.text : undefined}
        previewClassName={previewClassName}
      />
    ) : rowStatusText && needsYou && backgrounds ? (
      // With chat backgrounds on, a chat that wants the user carries an amber mark before the
      // words (pictures carry no status badge).
      <View className={cn("flex-row items-center gap-1", statusOnDetailLine && "min-w-0 flex-1")}>
        <SymbolView
          name={status === "approval" ? "exclamationmark.shield" : "questionmark.bubble"}
          size={12}
          tintColorClassName="accent-adaptive-amber-700-400"
          type="monochrome"
        />
        <ThreadRowStatusText
          className={statusClassName}
          status={question && statusOnDetailLine ? question : rowStatusText}
          preview={statusOnDetailLine && !question ? preview?.text : undefined}
          previewClassName={previewClassName}
        />
      </View>
    ) : rowStatusText ? (
      <ThreadRowStatusText
        className={statusClassName}
        status={rowStatusText}
        preview={statusOnDetailLine && !showingBackgroundProgress ? preview?.text : undefined}
        previewClassName={previewClassName}
      />
    ) : null;
  // With nothing to say on the second line (no reply, status or error), the title takes two.
  const showsPreviewLine = Boolean(rowDetails.preview && preview && !props.searchMatch);
  const titleWraps = statusOnDetailLine && !rowError && !rowStatus && !showsPreviewLine;
  const hasDetailMarks = Boolean(pr) || Boolean(providerInstance && rowDetails.agent);
  // Give the title the full width while working. The agent mark sits alongside the
  // timer and step, except when a link, queue or comparison needs a trailing column.
  const inlineMarks =
    statusOnDetailLine &&
    status === "working" &&
    !timeLabel &&
    !thread.source.comparison &&
    !linked &&
    !props.hasQueuedMessages &&
    !snoozeWakeLabelText;
  const renderDetailMarks = () => (
    <>
      {pr ? (
        <View className="flex-row items-center gap-1" accessibilityLabel={pr.accessibilityLabel}>
          <SymbolView
            name={pr.kind === "stack" ? "square.3.layers.3d" : "arrow.triangle.pull"}
            size={12}
            tintColorClassName={
              pr.state === null || pr.isDraft
                ? rowAppearance.mutedIconTintClassName
                : pr.state === "open"
                  ? "accent-adaptive-emerald-600-400"
                  : pr.state === "closed"
                    ? "accent-adaptive-rose-600-400"
                    : "accent-adaptive-violet-600-400"
            }
          />
          <Text
            accessibilityLabel={pr.accessibilityLabel}
            className={cn("text-xs", pr.textClassName)}
            style={{ fontFamily: MONO_FONT }}
          >
            {pr.label}
          </Text>
        </View>
      ) : null}
      {providerInstance && rowDetails.agent ? (
        // Only the provider the chat is on now: an earlier one drawn behind it read as if both
        // were running. The account badge keeps same-driver instances distinct; the row's
        // spoken label carries the instance name.
        <ProviderInstanceIcon
          model={thread.modelSelection.model}
          iconUrl={providerIconUrl}
          provider={providerInstance.driverKind}
          size={14}
          displayName={providerInstance.displayName}
          accentColor={providerInstance.accentColor}
          showBadge={providerInstance.showBadge}
          surfaceColor={rowAppearance.providerIconSurfaceColor}
        />
      ) : null}
    </>
  );
  const rowBody = discord ? (
    <View
      style={{
        minHeight: child ? 38 : 44,
        paddingHorizontal: 10,
        marginLeft: child
          ? thread.lineage.rootThreadId === thread.lineage.parentThreadId
            ? 26
            : 42
          : 0,
        flexDirection: "row",
        alignItems: "center",
        gap: 9,
        borderRadius: 4,
        backgroundColor: selected ? theme["--color-thread-selected"] : theme["--color-drawer"],
      }}
    >
      {child ? (
        <View
          style={{
            position: "absolute",
            left: -12,
            top: 0,
            height: 20,
            width: 15,
            borderLeftWidth: 1,
            borderBottomWidth: 1,
            borderBottomLeftRadius: 8,
            borderColor: theme["--color-border"],
          }}
        />
      ) : null}
      {isUnread ? (
        <View
          style={{
            position: "absolute",
            left: -5,
            width: 5,
            height: 8,
            borderRadius: 3,
            backgroundColor: theme["--color-foreground"],
          }}
        />
      ) : null}
      {child ? (
        <SymbolView name="bubble.left" size={17} tintColorClassName="accent-foreground-muted" />
      ) : (
        <Text className="text-foreground-muted" style={{ fontSize: 26, width: 22 }}>
          #
        </Text>
      )}
      <Text
        numberOfLines={1}
        className={cn(
          "min-w-0 flex-1",
          isUnread || needsCount
            ? "text-foreground font-t3-bold"
            : "text-foreground-muted font-t3-medium",
        )}
        style={{ fontSize: child ? 14 : 16, fontWeight: isUnread || needsCount ? "600" : "500" }}
      >
        {searchTitle}
      </Text>
      {thread.source.comparison ? (
        <Text
          className="text-xs text-foreground-muted"
          accessibilityLabel={`${thread.source.comparison.threadIds.length} ${thread.source.comparison.threadIds.length === 1 ? "model" : "models"}`}
        >
          {thread.source.comparison.threadIds.length}{" "}
          {thread.source.comparison.threadIds.length === 1 ? "model" : "models"}
        </Text>
      ) : null}
      {runWait !== null ? (
        <Text numberOfLines={1} className="max-w-[48%] truncate text-xs text-foreground-muted">
          {turnWaitLabel(runWait)}
        </Text>
      ) : status === "working" ? (
        <View
          style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: "#23A55A" }}
          accessibilityLabel="Working"
        />
      ) : status === "connecting" || status === "reconnecting" || status === "offline" ? (
        <Text className="text-xs text-foreground-muted">{STATUS_LABEL_BY_STATUS[status]}</Text>
      ) : waitingLabel && (status === "ready" || status === "waiting") ? (
        <Text numberOfLines={1} className="max-w-[48%] truncate text-xs text-foreground-muted">
          {waitingLabel}
        </Text>
      ) : null}
      {needsCount > 0 ? (
        <View
          accessibilityLabel={`${needsCount} need you`}
          style={{
            minWidth: 20,
            paddingHorizontal: 5,
            borderRadius: 10,
            backgroundColor: "#F23F43",
            alignItems: "center",
          }}
        >
          <Text style={{ fontSize: 12, fontWeight: "700", color: "#FFFFFF" }}>{needsCount}</Text>
        </View>
      ) : null}
      {linked ? (
        <View
          accessible
          accessibilityLabel={linkedCount > 1 ? `${linkedCount} linked chats` : "Linked chat"}
          className="flex-row items-center gap-0.5"
        >
          <SymbolView name="link" size={12} tintColorClassName="accent-foreground-muted" />
          {linkedCount > 1 ? (
            <Text className="text-[10px] font-t3-bold text-foreground-muted">{linkedCount}</Text>
          ) : null}
        </View>
      ) : null}
      {props.searchMatch && !privacy ? (
        <SymbolView name="magnifyingglass" size={12} tintColorClassName="accent-foreground-muted" />
      ) : null}
    </View>
  ) : (
    <View className={cn("flex-row items-center", sidebarPane ? "gap-2" : "gap-3")}>
      {rowPicture}
      <View className="min-w-0 flex-1">
        <View className="flex-row items-center">
          {isUnread ? <UnreadDot /> : null}
          <Text
            className={cn(
              "min-w-0 flex-1 text-base",
              isUnread ? "font-t3-semibold" : "font-t3-medium",
              selected
                ? selectedThreadRowColors.foregroundClassName
                : rowAppearance.foregroundClassName,
            )}
            // A row with nothing on its second line lets the title take two.
            numberOfLines={titleWraps ? 2 : 1}
            style={[TITLE_STYLE, sidebarPane && { fontSize: 15 }, glassShadow]}
          >
            {searchTitle}
          </Text>
        </View>
        {props.searchMatch &&
        !privacy &&
        (props.searchMatch.messageId !== null ||
          props.searchMatch.matchedModel ||
          props.searchMatch.matchedHarness) ? (
          <View className="mt-0.5">
            <ThreadSearchMatchExcerpt
              sidebar={sidebarPane}
              match={props.searchMatch}
              query={props.searchQuery ?? ""}
              selected={selected}
            />
          </View>
        ) : null}
        {titleWraps ? null : (
          <View className="mt-px min-h-[18px] flex-row items-center">
            {rowError ? (
              <ThreadRowStatusText
                className={cn(
                  "min-w-0 flex-1",
                  statusOnDetailLine ? "text-[13px] leading-[18px]" : "text-xs",
                  status === "limited" ? "text-warning-foreground" : "text-danger-foreground",
                )}
                status={statusOnDetailLine ? rowStatusText : undefined}
                preview={preview?.text}
                error={rowError}
              />
            ) : statusOnDetailLine && rowStatus ? (
              rowStatus
            ) : rowDetails.preview && preview && !props.searchMatch ? (
              <Text
                className={cn("min-w-0 flex-1 text-[13px] leading-[18px]", previewClassName)}
                numberOfLines={1}
                style={glassShadow}
              >
                {preview.text}
              </Text>
            ) : (
              <View className="flex-1" />
            )}
            {inlineMarks && hasDetailMarks ? (
              <View className="ml-2 flex-row items-center gap-1.5">{renderDetailMarks()}</View>
            ) : null}
          </View>
        )}
      </View>
      {inlineMarks ? null : (
        <View className="items-end gap-1">
          <View className="flex-row items-center gap-1.5">
            {thread.source.comparison ? (
              <Text
                className="text-xs text-foreground-muted"
                accessibilityLabel={`${thread.source.comparison.threadIds.length} ${thread.source.comparison.threadIds.length === 1 ? "model" : "models"}`}
              >
                {thread.source.comparison.threadIds.length}{" "}
                {thread.source.comparison.threadIds.length === 1 ? "model" : "models"}
              </Text>
            ) : null}
            {linked ? (
              <View
                accessible
                accessibilityLabel={linkedCount > 1 ? `${linkedCount} linked chats` : "Linked chat"}
                className="flex-row items-center gap-0.5"
              >
                <SymbolView
                  name="link"
                  size={11}
                  tintColorClassName={rowAppearance.mutedIconTintClassName}
                  type="monochrome"
                />
                {linkedCount > 1 ? (
                  <Text className="text-[10px] font-t3-bold text-foreground-muted">
                    {linkedCount}
                  </Text>
                ) : null}
              </View>
            ) : null}
            {props.hasQueuedMessages ? <QueuedMessageIcon selected={selected} /> : null}
            {snoozeWakeLabelText !== undefined ? (
              <View className="flex-row items-center gap-1">
                <SymbolView
                  name="clock"
                  size={11}
                  tintColorClassName={
                    selected
                      ? selectedThreadRowColors.iconTintClassName
                      : rowAppearance.tertiaryIconTintClassName
                  }
                  type="monochrome"
                />
                <Text className={cn("text-xs", trailingTextClassName)}>{snoozeWakeLabelText}</Text>
              </View>
            ) : !statusOnDetailLine && rowStatus ? (
              rowStatus
            ) : timeLabel ? (
              <Text className={cn("text-[12.5px] tabular-nums", trailingTextClassName)}>
                {timeLabel}
              </Text>
            ) : null}
          </View>
          {hasDetailMarks ? (
            <View className="flex-row items-center gap-1.5">{renderDetailMarks()}</View>
          ) : null}
        </View>
      )}
    </View>
  );

  // Rows are rounded cards: the phone's list insets them, the wide sidebar's list already does.
  const rowInner =
    discord || sidebarPane ? (
      rowBody
    ) : (
      <View className={THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME}>{rowBody}</View>
    );

  const rowContent = (close: () => void) => (
    <RowPressable
      key={`${thread.environmentId}:${thread.id}`}
      interactionClassName={rowAppearance.interactionClassName}
      interactionOpacity={rowAppearance.interactionOpacity}
      background={rowBackground}
      className={discord ? "mx-2 my-px" : rowAppearance.className}
      accessibilityHint="Opens the chat"
      accessibilityLabel={threadRowAccessibilityLabel({
        title: displayTitle,
        ...(providerNameLabel ? { providerName: providerNameLabel } : {}),
        status,
        question,
        goalActive: thread.goal?.status === "active",
        unread: isUnread,
        queued: props.hasQueuedMessages === true,
        pinned: pinnedRow,
        settled: props.settled === true,
        snoozed: snoozedRow,
        wakeLabel: snoozeWakeLabelText,
        waitingLabel:
          (statusOnDetailLine || discord) && snoozeWakeLabelText === undefined
            ? waitingLabel
            : undefined,
        pullRequestLabel: pr?.accessibilityLabel,
      })}
      accessibilityRole="button"
      accessibilityState={{ selected }}
      accessibilityActions={accessibilityActions}
      onAccessibilityAction={({ nativeEvent }) => {
        if (!accessibilityActions.some((action) => action.name === nativeEvent.actionName)) return;
        close();
        handleMenuAction({ nativeEvent: { event: nativeEvent.actionName } });
      }}
      onTouchStart={refreshSnoozePresets}
      onPressIn={() => preloadPhoneThread(thread.environmentId, thread.id)}
      onPress={() => {
        close();
        if (discord) void DiscordHaptics.impactAsync(DiscordHaptics.ImpactFeedbackStyle.Light);
        onSelectThread(thread);
      }}
      style={discord ? { backgroundColor: theme["--color-drawer"] } : rowAppearance.cardStyle}
    >
      {rowInner}
    </RowPressable>
  );

  // Rows without a swipe still sit in the same rounded, spaced frame as the rest.
  if (props.readOnly)
    return (
      <View style={discord ? undefined : rowAppearance.swipeContainerStyle}>
        <View
          accessible
          accessibilityLabel={
            providerNameLabel ? `${displayTitle}, ${providerNameLabel}` : displayTitle
          }
          accessibilityState={{ disabled: true }}
          className={discord ? "mx-2 my-px" : rowAppearance.className}
          style={discord ? { backgroundColor: theme["--color-drawer"] } : rowAppearance.cardStyle}
        >
          {rowBackground}
          {rowInner}
        </View>
      </View>
    );
  if (!canOperateThread)
    return (
      <View style={discord ? undefined : rowAppearance.swipeContainerStyle}>
        {rowContent(() => {})}
      </View>
    );

  return (
    <View collapsable={false}>
      {customSnoozeOpen && (
        <CustomSnoozeSheet onClose={() => setCustomSnoozeOpen(false)} onSnooze={handleSnooze} />
      )}
      {lookOpen && auraBase !== undefined && (
        <ChatLookSheet
          title={displayTitle}
          seed={thread.id}
          base={auraBase}
          painting={paint}
          look={appearance}
          onClose={() => setLookOpen(false)}
        />
      )}
      <ThreadSwipeable
        dormant={dormant}
        threadKey={`${thread.environmentId}:${thread.id}`}
        backgroundColor={discord ? theme["--color-drawer"] : rowAppearance.swipeBackgroundColor}
        containerStyle={rowAppearance.swipeContainerStyle}
        enableTrackpadSwipe
        // Full swipe commits the advertised primary action (Archive / Wake),
        // never the secondary snooze action.
        fullSwipeAction="primary"
        fullSwipeWidth={
          props.fullSwipeWidth !== undefined
            ? props.fullSwipeWidth - (discord ? 72 : 0)
            : windowWidth - (discord ? 88 : 32)
        }
        onDelete={handleDelete}
        onSwipeableClose={props.onSwipeableClose}
        onSwipeableWillOpen={props.onSwipeableWillOpen}
        primaryAction={primaryAction}
        secondaryAction={secondaryAction}
        resetKey={threadListV2SwipeResetKey({
          thread,
          snoozed: snoozedRow,
          settled: props.settled === true,
        })}
        simultaneousWith={props.simultaneousSwipeGesture}
        threadTitle={displayTitle}
      >
        {(close) => (
          <ControlPillMenu
            actions={menuActions}
            onPressAction={handleMenuAction}
            onMenuInteractionStart={refreshSnoozePresets}
            onOpenMenu={refreshSnoozePresets}
            shouldOpenOnLongPress
          >
            {rowContent(close)}
          </ControlPillMenu>
        )}
      </ThreadSwipeable>
    </View>
  );
});
