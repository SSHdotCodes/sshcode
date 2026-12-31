import type { ContextMenuItem, OrchestrationV2PendingBackgroundTask } from "@t3tools/contracts";
import type { SnoozePreset } from "@t3tools/client-runtime/state/thread-settled";

// Task ids for app-owned monitors in the background-work line, apart from provider tasks.
export const APP_MONITOR_TASK_PREFIX = "app-monitor:";

/**
 * Ids for the per-thread action menu. Snooze presets are dispatched as
 * `snooze:<presetId>` so the union stays closed while the preset list
 * remains data-driven.
 */
export type ThreadActionMenuId =
  | "open-terminal"
  | "new-thread-on-branch"
  | "filter-by-project"
  | "project-settings"
  | "pin"
  | "unpin"
  | "settle"
  | "unsettle"
  | "auto-settle"
  | "auto-settle:enabled"
  | "auto-settle:disabled"
  | "snooze"
  | `snooze:${string}`
  | "unsnooze"
  | "mute-notifications"
  | "unmute-notifications"
  | "all-subagents"
  | "message-subagents"
  | "move-chat"
  | "rename"
  | "regenerate-title"
  | "mark-read"
  | "mark-unread"
  | "copy"
  | "copy-path"
  | "copy-branch"
  | "copy-thread-id"
  | "export"
  | "export-markdown"
  | "export-json"
  | "archive"
  | "delete";

export type DraftActionMenuId =
  | "copy"
  | "copy-path"
  | "copy-branch"
  | "project-settings"
  | "discard";

/** Right-click menu for an unsent draft row in the sidebar. */
export function buildDraftActionMenuItems(options: {
  readonly hasPath: boolean;
  readonly hasBranch: boolean;
  readonly hasProject: boolean;
}): ReadonlyArray<ContextMenuItem<DraftActionMenuId>> {
  return [
    {
      id: "copy",
      label: "Copy",
      icon: "copy",
      disabled: !options.hasPath && !options.hasBranch,
      children: [
        ...(options.hasPath ? [{ id: "copy-path" as const, label: "Path", icon: "folder" }] : []),
        ...(options.hasBranch
          ? [{ id: "copy-branch" as const, label: "Branch", icon: "git-branch" }]
          : []),
      ],
    },
    ...(options.hasProject
      ? [{ id: "project-settings" as const, label: "Project settings", icon: "settings" }]
      : []),
    {
      id: "discard",
      label: "Discard draft",
      icon: "trash",
      destructive: true,
      separatorBefore: true,
    },
  ];
}

export interface ThreadActionMenuState {
  readonly canOperate: boolean;
  readonly canExport?: boolean;
  /** Why the actions that change the chat are off when `canOperate` is false. */
  readonly operateRefusal: string;
  readonly branch: string | null;
  /**
   * Project scoping for the thread list. Null on surfaces with no scoped
   * list behind the menu (the chat header), where the item must not show.
   */
  readonly projectFilter: {
    readonly label: string;
    /** True when the list is already scoped to this thread's project. */
    readonly isActive: boolean;
  } | null;
  /** False for chats without a project, whose scratch folder has no project settings. */
  readonly hasProject: boolean;
  readonly isPinned: boolean;
  readonly isSettled: boolean;
  /** A settled chat that still works or needs an answer stays off the shelf, and can be unread. */
  readonly isOnSettledShelf?: boolean;
  readonly isUnread?: boolean;
  /** False while the user has turned automatic settlement off for this thread. */
  readonly autoSettleEnabled: boolean;
  readonly isSnoozed: boolean;
  readonly isMuted: boolean;
  /** How many subagents the open chat has started; from two on, one page shows them all. */
  readonly subagentCount?: number;
  /** The chat has working or waiting subagents this client can write to. */
  readonly canMessageSubagents?: boolean;
  readonly move?: { readonly label: string; readonly reason: string | null };
  readonly isRegeneratingTitle: boolean;
  /** Archive rejects a thread with an attached provider, so disable it here rather than let the action fail. */
  readonly isRunning: boolean;
  readonly longRunningWork?:
    | { readonly monitorCount: number; readonly runningSubagentCount: number }
    | undefined;
  readonly pendingBackgroundTasks?: ReadonlyArray<OrchestrationV2PendingBackgroundTask> | undefined;
  readonly supports: {
    readonly settlement: boolean;
    /** Server understands thread.auto-settle.set. */
    readonly autoSettleOptOut: boolean;
    readonly snooze: boolean;
    /** Server keeps the chat muted. False for a subagent, whose alerts are its lead chat's. */
    readonly muting: boolean;
    readonly pinning: boolean;
    readonly titleRegeneration: boolean;
  };
  readonly snoozePresets: ReadonlyArray<SnoozePreset>;
}

/** Local navigation, read markers, and copying remain available to read-only clients. */
export function threadActionRequiresOperate(action: ThreadActionMenuId): boolean {
  return ![
    "new-thread-on-branch",
    "all-subagents",
    "project-settings",
    "mark-read",
    "mark-unread",
    "copy",
    "copy-path",
    "copy-branch",
    "copy-thread-id",
  ].includes(action);
}

/**
 * The app-owned monitors `archiveActionLabel` counted, to send along with the archive: the
 * server refuses to end a durable job nobody was told about, such as one started since.
 */
export const monitorsToStop = (thread: {
  readonly pendingBackgroundTasks?: ReadonlyArray<{ readonly taskId: string }>;
}) =>
  (thread.pendingBackgroundTasks ?? []).flatMap(({ taskId }) =>
    taskId.startsWith(APP_MONITOR_TASK_PREFIX)
      ? [taskId.slice(APP_MONITOR_TASK_PREFIX.length)]
      : [],
  );

/** Undo restores the chat, but cannot restart its subagents and monitors. */
export function archiveActionLabel(
  action: string,
  ...threads: ReadonlyArray<
    Pick<ThreadActionMenuState, "longRunningWork" | "pendingBackgroundTasks">
  >
) {
  let monitors = 0;
  let subagents = 0;
  for (const thread of threads) {
    monitors += thread.longRunningWork?.monitorCount ?? 0;
    // The running count excludes subagents waiting for their limit to reset. Archive cancels
    // their automatic restarts too.
    subagents += thread.longRunningWork?.runningSubagentCount ?? 0;
    for (const task of thread.pendingBackgroundTasks ?? []) {
      if (task.kind === "subagent" && !task.held && task.usageLimitPause) subagents++;
    }
  }
  const count = (kind: string, total: number) =>
    total > 0 ? [`${total} ${kind}${total === 1 ? "" : "s"}`] : [];
  const stopped = [...count("subagent", subagents), ...count("monitor", monitors)];
  return stopped.length > 0 ? `${action} and stop ${stopped.join(" and ")}` : action;
}

export function markReadMenuItem(count?: number) {
  return { id: "mark-read", label: count ? `Mark read (${count})` : "Mark read" } as const;
}

export function bulkReadMenuItems(unread: number, canMarkUnread: number) {
  return [
    ...(unread ? [markReadMenuItem(unread)] : []),
    ...(canMarkUnread || !unread ? [markUnreadMenuItem(canMarkUnread === 0, canMarkUnread)] : []),
  ];
}

export function markUnreadMenuItem(isSettled: boolean, count?: number) {
  return {
    id: "mark-unread" as const,
    label: count ? `Mark unread (${count})` : "Mark unread",
    ...(isSettled ? { disabled: true, sublabel: "Un-settle first to mark unread." } : {}),
  };
}

/**
 * Single source for the per-thread action menu: the sidebar row's right-click
 * menu and the chat header menu share labels, ordering, and capability gating.
 * Each surface supplies state for the actions it supports.
 */
export function buildThreadActionMenuItems(
  state: ThreadActionMenuState,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  const items: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> = [
    ...(state.branch
      ? [
          {
            id: "new-thread-on-branch" as const,
            label: `New chat on ${state.branch}`,
            icon: "message-square-plus",
          },
        ]
      : []),
    ...(state.supports.pinning
      ? [
          state.isPinned
            ? { id: "unpin" as const, label: "Unpin", icon: "pin-off" }
            : { id: "pin" as const, label: "Pin", icon: "pin" },
        ]
      : []),
    // Both lifecycle actions stay available on pinned threads: settling
    // clears the pin ("done" beats "keep on top"), and snoozing hides the
    // card until wake with the pin intact.
    ...(state.supports.settlement
      ? [
          state.isSettled
            ? { id: "unsettle" as const, label: "Un-settle", icon: "circle-check" }
            : { id: "settle" as const, label: "Settle", icon: "circle-check" },
        ]
      : []),
    ...(state.supports.snooze
      ? [
          state.isSnoozed
            ? { id: "unsnooze" as const, label: "Wake chat", icon: "clock" }
            : {
                id: "snooze" as const,
                label: "Snooze",
                icon: "clock",
                children: [
                  ...state.snoozePresets.map((preset) => ({
                    id: `snooze:${preset.id}` as const,
                    label: `${preset.label} (${preset.whenLabel})`,
                  })),
                  { id: "snooze:custom" as const, label: "Custom…", separatorBefore: true },
                ],
              },
        ]
      : []),
    ...(state.supports.muting
      ? [
          state.isMuted
            ? { id: "unmute-notifications" as const, label: "Unmute notifications", icon: "bell" }
            : { id: "mute-notifications" as const, label: "Mute notifications", icon: "bell-off" },
        ]
      : []),
    ...((state.subagentCount ?? 0) >= 2
      ? [
          {
            id: "all-subagents" as const,
            label: `All ${state.subagentCount!.toLocaleString("en-US")} subagents on one page`,
            icon: "rows-3",
          },
        ]
      : []),
    ...(state.canMessageSubagents
      ? [
          {
            id: "message-subagents" as const,
            label: "Message all subagents",
            icon: "messages-square",
          },
        ]
      : []),
    { id: "rename", label: "Rename", icon: "pencil", separatorBefore: true },
    ...(state.supports.titleRegeneration
      ? [
          {
            id: "regenerate-title" as const,
            label: state.isRegeneratingTitle ? "Regenerating…" : "Regenerate title",
            icon: "refresh-cw",
            ...(state.isRegeneratingTitle
              ? { disabled: true, sublabel: "Wait for the new title." }
              : {}),
          },
        ]
      : []),
    {
      ...(state.isUnread
        ? markReadMenuItem()
        : markUnreadMenuItem(state.isOnSettledShelf ?? state.isSettled)),
      icon: "mail-open",
    },
    ...(state.projectFilter
      ? [
          {
            id: "filter-by-project" as const,
            label: state.projectFilter.isActive
              ? "Show all projects"
              : `Filter by ${state.projectFilter.label}`,
            icon: "folder-tree",
          },
        ]
      : []),
    // A submenu with the current option checked, not a one-shot action:
    // this is a setting, and it sits with the other per-thread settings
    // rather than the lifecycle verbs above. Disabled keeps ongoing
    // threads out of the settled shelf no matter how quiet they get.
    ...(state.supports.autoSettleOptOut
      ? [
          {
            id: "auto-settle" as const,
            label: "Auto-settle",
            icon: "timer",
            children: [
              {
                id: "auto-settle:enabled" as const,
                label: "Enabled",
                checked: state.autoSettleEnabled,
              },
              {
                id: "auto-settle:disabled" as const,
                label: "Disabled",
                checked: !state.autoSettleEnabled,
              },
            ],
          },
        ]
      : []),
    {
      id: "copy",
      label: "Copy",
      icon: "copy",
      separatorBefore: true,
      children: [
        { id: "copy-path", label: "Path", icon: "folder" },
        ...(state.branch
          ? [{ id: "copy-branch" as const, label: "Branch", icon: "git-branch" }]
          : []),
        { id: "copy-thread-id", label: "Chat ID", icon: "hash" },
      ],
    },
    ...(state.canExport && state.canOperate
      ? [
          {
            id: "export" as const,
            label: "Export chat",
            icon: "square-arrow-out-up-right",
            children: [
              { id: "export-markdown" as const, label: "Markdown" },
              { id: "export-json" as const, label: "JSON" },
            ],
          },
        ]
      : []),
    ...(state.hasProject
      ? [{ id: "project-settings" as const, label: "Project settings", icon: "settings" }]
      : []),
    // Archive removes the thread from the sidebar while keeping its
    // conversation under Settings > Archived threads — distinct from Settle
    // (stays visible in the Settled shelf) and Delete (clears history for
    // good), so it sits beside Delete without borrowing its destructive
    // styling.
    ...(state.move === undefined
      ? []
      : [
          {
            id: "move-chat" as const,
            label: state.move.label,
            icon: "monitor-up",
            separatorBefore: true,
            ...(state.move.reason === null ? {} : { sublabel: state.move.reason, disabled: true }),
          },
        ]),
    {
      id: "archive",
      label: archiveActionLabel("Archive", state),
      icon: "archive",
      ...(state.isRunning ? { disabled: true, sublabel: "Press Stop in the chat first." } : {}),
      separatorBefore: state.move === undefined,
    },
    {
      id: "delete",
      label: "Delete",
      destructive: true,
      icon: "trash",
      separatorBefore: true,
    },
  ];
  return state.canOperate
    ? items
    : items.map((item) =>
        threadActionRequiresOperate(item.id)
          ? {
              ...item,
              disabled: true,
              sublabel: state.operateRefusal,
              ...(item.children
                ? { children: item.children.map((child) => ({ ...child, disabled: true })) }
                : {}),
            }
          : item,
      );
}
