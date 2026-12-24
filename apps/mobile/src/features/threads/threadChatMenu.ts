import type { SnoozePreset } from "@t3tools/client-runtime/state/thread-settled";
import type { ServerConfig } from "@t3tools/contracts";

export type ThreadChatMenuItem = {
  readonly id: string;
  readonly label: string;
  /** SF Symbol name. */
  readonly icon?: string;
  readonly subtitle?: string;
  readonly disabled?: boolean;
  readonly destructive?: boolean;
  /** A setting's current choice. */
  readonly checked?: boolean;
  readonly items?: ReadonlyArray<ThreadChatMenuItem>;
};

export interface ThreadChatMenuState {
  readonly isPinned: boolean;
  readonly isSettled: boolean;
  readonly isSnoozed: boolean;
  /** False while the user has turned automatic settlement off for this chat. */
  readonly autoSettleEnabled: boolean;
  readonly isRegeneratingTitle: boolean;
  /** The user muted this chat: nothing in it alerts. */
  readonly isMuted?: boolean;
  /** Privacy mode hides titles, so renaming (which shows the title) is left out. */
  readonly privacy: boolean;
  readonly supports: {
    readonly pinning: boolean;
    readonly settlement: boolean;
    readonly snooze: boolean;
    /** Server understands thread.auto-settle.set. */
    readonly autoSettleOptOut: boolean;
    readonly titleRegeneration: boolean;
    /** Server keeps the chat muted. Not for a subagent, whose alerts are its lead chat's. */
    readonly muting?: boolean;
  };
  readonly snoozePresets: ReadonlyArray<SnoozePreset>;
}

/**
 * Auto-settle as on the Mac: a setting with its current choice checked, not a one-shot action.
 * Off keeps an ongoing chat out of the Settled shelf however quiet it gets.
 */
export function autoSettleMenuItem(enabled: boolean): ThreadChatMenuItem {
  return {
    id: "auto-settle",
    label: "Auto-settle",
    icon: "timer",
    items: [
      { id: "auto-settle:enabled", label: "Enabled", checked: enabled },
      { id: "auto-settle:disabled", label: "Disabled", checked: !enabled },
    ],
  };
}

/** Whether the chat's server takes thread.auto-settle.set; a boolean, so rows re-render only on a change. */
export const selectAutoSettleOptOut = (config: ServerConfig | null) =>
  config?.environment.capabilities.threadAutoSettleOptOut === true;

/** The Auto-settle choice a picked menu id stands for, or null for any other id. */
export function parseAutoSettleMenuId(id: string): boolean | null {
  if (id === "auto-settle:enabled") return true;
  if (id === "auto-settle:disabled") return false;
  return null;
}

/**
 * The open chat's own actions, with the Mac chat header menu's labels and order (Pin, Settle,
 * Snooze, Mute, Rename, Regenerate title, Auto-settle). Move, Archive and Delete stay where the
 * phone's More menu already puts them, last.
 */
export function buildThreadChatMenuItems(
  state: ThreadChatMenuState,
): ReadonlyArray<ThreadChatMenuItem> {
  return [
    ...(state.supports.pinning
      ? [
          state.isPinned
            ? { id: "unpin", label: "Unpin", icon: "pin.slash" }
            : { id: "pin", label: "Pin", icon: "pin" },
        ]
      : []),
    // Both stay offered on a pinned chat: settling clears the pin, snoozing keeps it.
    ...(state.supports.settlement
      ? [
          state.isSettled
            ? { id: "unsettle", label: "Un-settle", icon: "arrow.uturn.backward" }
            : { id: "settle", label: "Settle", icon: "checkmark" },
        ]
      : []),
    ...(state.supports.snooze
      ? [
          state.isSnoozed
            ? { id: "unsnooze", label: "Wake chat", icon: "clock" }
            : {
                id: "snooze",
                label: "Snooze",
                icon: "clock",
                items: [
                  ...state.snoozePresets.map((preset) => ({
                    id: `snooze:${preset.id}`,
                    label: preset.label,
                    subtitle: preset.whenLabel,
                  })),
                  { id: "snooze:custom", label: "Custom…" },
                ],
              },
        ]
      : []),
    ...(state.supports.muting
      ? [
          state.isMuted
            ? { id: "unmute", label: "Unmute", icon: "bell" }
            : { id: "mute", label: "Mute", icon: "bell.slash" },
        ]
      : []),
    ...(state.privacy ? [] : [{ id: "rename", label: "Rename", icon: "square.and.pencil" }]),
    ...(state.supports.titleRegeneration
      ? [
          {
            id: "regenerate-title",
            label: state.isRegeneratingTitle ? "Regenerating…" : "Regenerate title",
            icon: "arrow.clockwise",
            ...(state.isRegeneratingTitle ? { disabled: true } : {}),
          },
        ]
      : []),
    ...(state.supports.autoSettleOptOut ? [autoSettleMenuItem(state.autoSettleEnabled)] : []),
  ];
}

export const THREAD_CHAT_DELETE_MENU_ITEM: ThreadChatMenuItem = {
  id: "delete",
  label: "Delete",
  icon: "trash",
  destructive: true,
};
