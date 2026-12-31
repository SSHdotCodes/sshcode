import {
  connectionWorkStatus,
  type EnvironmentConnectionPhase,
} from "@t3tools/client-runtime/connection";
import {
  type EnvironmentThreadShell,
  resolveThreadWorkingStartedAt,
} from "@t3tools/client-runtime/state/models";
import {
  type ChatOrderInput,
  type ChatStatus,
  type ChatStatusInput,
  chatIsUnread,
  chatNeedsYou,
  chatPlace,
  compareChatPlaces,
  hasUnseenCompletion,
  isChatBusy as isSidebarSessionBusy,
  isChatOnSettledShelf,
  resolveChatStatus as resolveSidebarThreadStatus,
  resolveThreadLastVisitedAt,
} from "@t3tools/client-runtime/state/chat-order";
import { ALL_CHATS_TAB } from "@t3tools/client-runtime/state/chat-tabs";
import { displayThreadTitle, privacyLabel } from "@t3tools/client-runtime/privacy";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { failureText } from "@t3tools/client-runtime/needsYou";
import { formatProviderResetTime } from "@t3tools/client-runtime/providerHealth";
import { failureNeedsYou } from "@t3tools/client-runtime/state/thread-inbox";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { turnWait } from "@t3tools/shared/chatControls";
import { threadPullRequestSearchTerms } from "@t3tools/shared/threadPullRequests";
import { messagePreviewLine } from "@t3tools/shared/messagePreview";
import * as React from "react";
import {
  isAtomCommandInterrupted,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { DraggableSyntheticListeners } from "@dnd-kit/core";
import { defaultAnimateLayoutChanges, type AnimateLayoutChanges } from "@dnd-kit/sortable";
import {
  type EnvironmentThreadSearchMatch,
  mergeThreadSearchResults,
  resolveThreadSearchActivityAt,
  threadSearchContextTerms,
  threadSearchMatchKey,
} from "@t3tools/client-runtime/state/thread-search";
import {
  SECRET_REQUEST_TURN_ITEM_ID_PREFIX,
  type ContextMenuItem,
  type EnvironmentId,
  type ScopedThreadRef,
  type ThreadId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import type { SidebarProjectSortOrder, SidebarThreadSortOrder } from "@t3tools/contracts/settings";
import type { AsyncResult } from "effect/reactivity";
import { planPinnedReorder } from "@t3tools/client-runtime/state/thread-sort";
import {
  effectiveSnoozed,
  threadWokeAt,
  type ThreadSnoozeShell,
} from "@t3tools/client-runtime/state/thread-settled";
import {
  getThreadSortTimestamp,
  sortThreads,
  toSortableTimestamp,
  type ThreadSortInput,
} from "../lib/threadSort";
import type { SidebarThreadSummary, Thread } from "../types";
import type { DiscordMachine } from "./discord/DiscordNavigation";
import { createKeeper, sameFlatEntries } from "../lib/keepValue";
import { cn, normalizeSearchText } from "../lib/utils";
import { arrayElementsEqual } from "@t3tools/client-runtime/state/entities";
import { isLatestRunSettled } from "../session-logic";
import { archiveActionLabel, bulkReadMenuItems } from "./threadActionMenu.logic";
import { threadMessagePreview } from "./threadMessagePreview";

export { threadMessagePreview as sidebarMessagePreview };
export { chatWaitsOnYou as sidebarSessionNeedsYou } from "@t3tools/client-runtime/state/chat-order";
export {
  hasUnseenCompletion,
  isSidebarSessionBusy,
  resolveSidebarThreadStatus,
  resolveThreadLastVisitedAt,
};

export function shouldNavigateAfterThreadPark(input: {
  readonly threadKey: string;
  readonly currentThreadKey: string | null;
  readonly action: "settle" | "snooze";
  readonly now: string;
  readonly thread: (ThreadSnoozeShell & Pick<SidebarThreadSummary, "settledOverride">) | null;
}): boolean {
  return (
    input.threadKey === input.currentThreadKey &&
    input.thread !== null &&
    (input.action === "settle"
      ? input.thread.settledOverride === "settled"
      : effectiveSnoozed(input.thread, { now: input.now }))
  );
}

export { nextThreadKeyAfterPark } from "@t3tools/client-runtime/state/thread-settled";

/**
 * Climbs subagent lineage to the visible lead chat that owns a sidebar row.
 * Guards against cycles and follows cross-computer parent links.
 */
export function resolveSidebarRootThreadRef(
  threadRef: ScopedThreadRef,
  lookup: (ref: ScopedThreadRef) => Pick<EnvironmentThreadShell, "lineage"> | null | undefined,
): ScopedThreadRef {
  let current = threadRef;
  const seen = new Set<string>([scopedThreadKey(current)]);
  for (;;) {
    const thread = lookup(current);
    if (!thread || thread.lineage.relationshipToParent !== "subagent") return current;
    const parentId = thread.lineage.parentThreadId;
    if (parentId === null) return current;
    const next = scopeThreadRef(
      thread.lineage.parentEnvironmentId ?? current.environmentId,
      parentId,
    );
    const nextKey = scopedThreadKey(next);
    if (seen.has(nextKey)) return current;
    seen.add(nextKey);
    current = next;
  }
}

const THREAD_SELECTION_SAFE_SELECTOR = "[data-thread-item], [data-thread-selection-safe]";
export const THREAD_JUMP_HINT_SHOW_DELAY_MS = 200;

export function shouldActivateSidebarRow(event: {
  readonly key: string;
  readonly repeat: boolean;
}): boolean {
  return !event.repeat && (event.key === "Enter" || event.key === " ");
}

export function resolveSidebarSearchNavigation(input: {
  readonly key: string;
  readonly index: number;
  readonly visibleCount: number;
  readonly totalCount: number;
  readonly pageSize: number;
}): { readonly index: number; readonly visibleCount: number } | null {
  if (input.key !== "ArrowDown" && input.key !== "ArrowUp") return null;
  const index = resolveSidebarFocusIndex(input.key, input.index, input.visibleCount);
  if (index === null) return null;
  if (
    input.key === "ArrowDown" &&
    input.index === input.visibleCount - 1 &&
    input.visibleCount < input.totalCount
  ) {
    return {
      index: input.visibleCount,
      visibleCount: Math.min(input.totalCount, input.visibleCount + input.pageSize),
    };
  }
  return { index, visibleCount: input.visibleCount };
}

export function resolveSidebarFocusIndex(key: string, index: number, count: number): number | null {
  if (count === 0 || index < 0 || index >= count) return null;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  if (key === "ArrowDown") return (index + 1) % count;
  if (key === "ArrowUp") return (index - 1 + count) % count;
  return null;
}

/** Only mounted rows participate, so collapsed shelves and motion clones
 * never receive focus. Arrowing moves focus; Enter opens the focused chat. */
export function focusSidebarRow(key: string, row: Element): boolean {
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(key)) return false;
  const rows = Array.from(
    row
      .closest('[data-sidebar="content"]')
      ?.querySelectorAll<HTMLElement>("[data-sidebar-thread-row]") ?? [],
  );
  const index = resolveSidebarFocusIndex(
    key,
    rows.findIndex((item) => item === row),
    rows.length,
  );
  if (index === null) return false;
  rows[index]?.focus({ preventScroll: true });
  rows[index]?.scrollIntoView({ block: "nearest", behavior: "instant" });
  return true;
}

export function sidebarPrefetchRevision(
  thread: Pick<SidebarThreadSummary, "latestRun" | "visibleItemCount">,
): string {
  return `${thread.latestRun?.runId ?? ""}:${thread.latestRun?.completedAt ?? ""}:${thread.visibleItemCount}`;
}

export function sidebarLastMessagePreview(items: readonly OrchestrationV2ProjectedTurnItem[]) {
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index]!.item;
    if (item.type !== "assistant_message" && item.type !== "user_message") continue;
    const preview = threadMessagePreview({
      role: item.type === "user_message" ? "user" : "assistant",
      text: item.text,
      ...(item.type === "user_message" ? { id: item.messageId } : {}),
      ...(item.type === "user_message" && item.linkedPeer !== undefined
        ? { linkedPeerTitle: item.linkedPeer.title }
        : {}),
    });
    if (preview) return preview;
  }
  return null;
}

/**
 * The last message a hover card can show without asking the chat's computer, or null to ask it.
 * The copy stored here is as old as the last visit from this device. `replyPreview` is how the
 * chat's latest reply opens, so it tells a copy the chat has left behind, and stands in for it.
 */
export function sidebarStoredPreview(input: {
  readonly stored: Parameters<typeof threadMessagePreview>[0];
  readonly replyPreview: string | null | undefined;
  readonly isWorking: boolean;
}): ReturnType<typeof threadMessagePreview> {
  const { replyPreview, stored } = input;
  if (
    stored !== null &&
    (!replyPreview ||
      (stored.role === "assistant" && messagePreviewLine(stored.text) === replyPreview))
  )
    return threadMessagePreview(stored);
  // While the agent works, the person may have written after its latest words.
  return replyPreview && !input.isWorking ? { label: "Agent", text: replyPreview } : null;
}

export function resolveSidebarRowAccessibility(input: {
  readonly title: string;
  readonly statusLabel: string | null;
  readonly projectDisplayName: string | null;
  readonly isActive: boolean;
}): { readonly label: string; readonly current: "page" | undefined } {
  return {
    // The title is the row's identity and must lead when users scan tasks.
    // Only static context belongs here; nested action labels remain separate controls.
    label: [input.title, input.statusLabel, input.projectDisplayName].filter(Boolean).join(", "),
    current: input.isActive ? "page" : undefined,
  };
}

// Visible sidebar rows are prewarmed into the thread-detail cache so opening a
// nearby thread usually reuses an already-hot subscription. Each prewarmed
// thread holds a live, fully hydrated detail subscription (all messages and
// activities, growing as agents work) for as long as the row stays visible,
// so this limit is a direct renderer-heap and server-load multiplier — keep
// it small; cold opens still render instantly from the cached snapshot.
const SIDEBAR_THREAD_PREWARM_LIMIT = 3;
// A small buffer keeps the next few rows warm without leasing every row that
// content-visibility leaves mounted below the scroll viewport.
const SIDEBAR_ROW_SUBSCRIPTION_OVERSCAN_PX = 160;

export function useSidebarRowSubscriptionLease(isActive: boolean): {
  readonly leaseLiveStatus: boolean;
  readonly rowRef: (row: HTMLElement | null) => (() => void) | undefined;
} {
  const [isNearViewport, setIsNearViewport] = React.useState(isActive);
  // Watched from the ref itself: the element as state would draw every new row a second time.
  // Settings hides the list without unmounting it, which only stops the watching.
  const rowRef = React.useCallback((row: HTMLElement | null) => {
    if (row === null) return;
    if (typeof IntersectionObserver === "undefined") {
      setIsNearViewport(true);
      return;
    }
    const observer = new IntersectionObserver(
      ([entry]) => setIsNearViewport(entry?.isIntersecting === true),
      {
        root: row.closest<HTMLElement>('[data-slot="scroll-area-viewport"]'),
        rootMargin: `${SIDEBAR_ROW_SUBSCRIPTION_OVERSCAN_PX}px 0px`,
      },
    );
    observer.observe(row);
    return () => observer.disconnect();
  }, []);

  return {
    leaseLiveStatus: isActive || isNearViewport,
    rowRef,
  };
}

// Only an explicit non-repository result proves the saved checkout is gone.
export function withoutRemovedCheckout<
  T extends { readonly branch: string | null; readonly worktreePath: string | null },
>(thread: T, status: { readonly isRepo?: boolean | undefined } | null): T {
  return status?.isRepo === false ? { ...thread, branch: null, worktreePath: null } : thread;
}

// A row keeps the last live value it rendered so a released lease never
// blanks its badge. The value is bound to `key`, so a different worktree or
// linked pull request cannot reuse the previous one.
export function useRetainedValue<T>(key: string | null, value: T | null): T | null {
  const retained = React.useRef<{ readonly key: string; readonly value: T } | null>(null);
  if (key !== null && value !== null) {
    retained.current = { key, value };
  }
  if (value !== null) return value;
  return key !== null && retained.current?.key === key ? retained.current.value : null;
}

// Sidebar.motion handles ordinary section changes. Sortable transforms own
// dragging; replaying their committed DOM order would animate the drop twice.
export const animateSidebarLayoutChanges: AnimateLayoutChanges = (args) =>
  args.isSorting ? defaultAnimateLayoutChanges(args) : false;

// Rows and section markers share one sortable list. The separators resolve
// the lifecycle action; Sidebar.drag previews the resulting layout. Pinned
// and active threads keep the dragged position; settled threads use time
// order. Snoozed rows can leave the shelf, but dropping into it is not
// supported because snoozing requires a wake time. The Working shelf (beta)
// follows live status, so it is neither a drag source nor a destination.

export type SidebarSection = "pinned" | "active" | "working" | "snoozed" | "settled";

/** Resolve the shelf a visible thread belongs to. Snooze is temporary and
 * wins until its wake boundary; settlement then wins over a stale pin. */
export function resolveSidebarThreadSection(input: {
  readonly snoozed: boolean;
  readonly settled: boolean;
  readonly pinned: boolean;
}): SidebarSection {
  if (input.snoozed) return "snoozed";
  if (input.settled) return "settled";
  if (input.pinned) return "pinned";
  return "active";
}

/** Sortable ids: thread rows use their scoped key; structural items use a
    colon-free prefix: scoped thread keys always contain a colon. */
const SIDEBAR_MARKER_PREFIX = "sidebar-marker-";

export type SidebarListMarker =
  /** The top boundary is also a landing target when there are no pins. */
  | "pinned-header"
  /** Stand-in rows so an empty section has somewhere for the gap to open. */
  | "active-placeholder"
  | "settled-placeholder"
  /** The boundary between pinned and active rows. */
  | "pinned-divider"
  | "working-header"
  | "snoozed-header"
  | "settled-header";

export function sidebarMarkerId(marker: SidebarListMarker): string {
  return `${SIDEBAR_MARKER_PREFIX}${marker}`;
}

export type SidebarListItem =
  | { readonly kind: "thread"; readonly key: string; readonly section: SidebarSection }
  | { readonly kind: "marker"; readonly marker: SidebarListMarker };

export function sidebarListItemId(item: SidebarListItem): string {
  return item.kind === "thread" ? item.key : sidebarMarkerId(item.marker);
}

/** The section a slot belongs to, read off the markers around it: from
    the top down, everything before the pinned divider is pinned, then the
    inbox until the first shelf header, each shelf until the next header,
    then settled. */
function sectionAtSidebarSlot(items: readonly SidebarListItem[], index: number): SidebarSection {
  let section: SidebarSection = "pinned";
  for (let i = 0; i < index && i < items.length; i += 1) {
    const item = items[i]!;
    if (item.kind !== "marker") continue;
    if (item.marker === "pinned-divider") section = "active";
    else if (item.marker === "active-placeholder") section = "active";
    else if (item.marker === "working-header") section = "working";
    else if (item.marker === "snoozed-header") section = "snoozed";
    else if (item.marker === "settled-header") section = "settled";
  }
  const here = items[index];
  // The placeholder is the empty Active target.
  if (here?.kind === "marker" && here.marker === "active-placeholder") return "active";
  return section;
}

/** Resolve the destination section and manual order from an arrayMove across
 * the separators. The working and snoozed shelves are never destinations. */
export type SidebarDropTarget = {
  readonly section: "pinned" | "active" | "settled";
  readonly pinnedOrder: readonly string[];
  readonly activeOrder: readonly string[];
};

export function resolveSidebarDropTarget(
  items: readonly SidebarListItem[],
  activeKey: string,
  overId: string,
  options: {
    readonly activeLeadingKeys?: ReadonlySet<string>;
  } = {},
): SidebarDropTarget | null {
  const activeIndex = items.findIndex((item) => sidebarListItemId(item) === activeKey);
  const overIndex = items.findIndex((item) => sidebarListItemId(item) === overId);
  const source = items[activeIndex];
  const over = items[overIndex];
  if (activeIndex === -1 || overIndex === -1 || source?.kind !== "thread") return null;
  if (source.section === "working") return null;
  const moved = items.filter((_, index) => index !== activeIndex);
  const slot = overIndex;
  moved.splice(slot, 0, source);
  const section =
    over?.kind === "marker" && over.marker === "active-placeholder"
      ? "active"
      : over?.kind === "thread"
        ? over.section
        : sectionAtSidebarSlot(moved, slot);
  if (section === "working" || section === "snoozed") return null;
  const order = (name: SidebarSection) =>
    moved.flatMap((item) =>
      item.kind === "thread" && (item.key === activeKey ? section : item.section) === name
        ? [item.key]
        : [],
    );
  return {
    section,
    pinnedOrder: order("pinned"),
    activeOrder: options.activeLeadingKeys
      ? [
          ...order("active").filter((key) => options.activeLeadingKeys!.has(key)),
          ...order("active").filter((key) => !options.activeLeadingKeys!.has(key)),
        ]
      : order("active"),
  };
}

export type SidebarThreadDropPlan =
  | { readonly kind: "none" }
  /** Within the pinned block: the existing key writes. */
  | {
      readonly kind: "reorder-pinned";
      readonly order: readonly string[];
      readonly assignments: ReadonlyArray<{ readonly id: string; readonly orderKey: string }>;
    }
  /** From another section into the pinned block. Fresh pins take `orderKey`
      on the pin command. `extraAssignments` land afterward, including the
      moved row when it was already pinned beneath a snooze. */
  | {
      readonly kind: "pin";
      readonly order: readonly string[];
      readonly orderKey: string | undefined;
      readonly extraAssignments: ReadonlyArray<{ readonly id: string; readonly orderKey: string }>;
    }
  | {
      readonly kind: "move-active";
      /** Null when the inbox is time-ordered: the drop has no placement. */
      readonly order: readonly string[] | null;
      readonly assignments: ReadonlyArray<{ readonly id: string; readonly orderKey: string }>;
      readonly unpin: boolean;
      readonly unsettle: boolean;
      readonly unsnooze: boolean;
    }
  | { readonly kind: "settle" };

/** What dropping in `to` does to a thread lifted from `from`, for the badge
    on the lifted row. Null while reordering inside one section and for the
    working and snoozed shelves, which cannot be drop targets. */
export type SidebarDropVerb = "pin" | "unpin" | "settle" | "unsettle" | "wake";

export function resolveSidebarDropVerb(
  from: SidebarSection,
  to: SidebarSection | null,
): SidebarDropVerb | null {
  if (from === "working" || to === null || to === from || to === "working" || to === "snoozed")
    return null;
  if (to === "pinned") return "pin";
  if (to === "settled") return "settle";
  if (from === "pinned") return "unpin";
  if (from === "settled") return "unsettle";
  return "wake";
}

/** Eligible rows between the pressed action and the pointer, in sidebar order. */
export function resolveSidebarSweepKeys(
  orderedKeys: readonly string[],
  originKey: string,
  targetKey: string,
  canApply: (key: string) => boolean,
): string[] {
  const origin = orderedKeys.indexOf(originKey);
  const target = orderedKeys.indexOf(targetKey);
  if (origin === -1 || target === -1) return [];
  return orderedKeys.slice(Math.min(origin, target), Math.max(origin, target) + 1).filter(canApply);
}

/** The thread row at a pointer height, clamped to the rows visible in the
    sidebar's scroll viewport. A gap between rows resolves to the row above
    it. Rows carry their key in data-thread-item, which departing motion
    clones drop. */
export function sidebarThreadKeyAtY(list: HTMLElement, y: number): string | null {
  const viewport = list.closest('[data-slot="scroll-area-viewport"]')?.getBoundingClientRect();
  const visibleY = viewport ? Math.min(Math.max(y, viewport.top), viewport.bottom - 1) : y;
  let key: string | null = null;
  for (const row of list.querySelectorAll<HTMLElement>("li[data-thread-item]")) {
    if (key !== null && row.getBoundingClientRect().top > visibleY) break;
    key = row.dataset.threadItem ?? null;
  }
  return key;
}

export function planSidebarThreadDrop(input: {
  readonly activeKey: string;
  readonly activeSection: SidebarSection;
  /** Snoozed threads can retain pinning and settlement beneath the shelf. */
  readonly activePinned?: boolean;
  readonly activeSettled?: boolean;
  readonly supportsSettlement?: boolean;
  readonly target: SidebarDropTarget;
  /** All pinned keys in displayed order before the drop. */
  readonly pinnedOrder: readonly string[];
  readonly pinnedKeysById: ReadonlyMap<string, string | null | undefined>;
  readonly reorderableKeys?: ReadonlySet<string>;
  readonly activeOrder: readonly string[];
  readonly activeKeysById: ReadonlyMap<string, string | null | undefined>;
  readonly activeReorderableKeys?: ReadonlySet<string>;
  /** Working beta: the inbox sorts by time, so drops only change lifecycle. */
  readonly activeTimeOrdered?: boolean;
}): SidebarThreadDropPlan {
  const {
    activeKey,
    activeSection,
    activePinned = activeSection === "pinned",
    activeSettled = activeSection === "settled",
    target,
    pinnedOrder,
    pinnedKeysById,
    reorderableKeys,
    activeOrder,
    activeKeysById,
    activeReorderableKeys,
  } = input;
  if (activeSection === "working") return { kind: "none" };
  if (input.supportsSettlement === false && (target.section === "settled" || activeSettled)) {
    return { kind: "none" };
  }
  // Rows whose server cannot store an order (an older server, or a machine
  // that is offline) are never written. Keyless ones sort outside the keyed
  // run, so they leave the plan; keyed ones stay as bounds. Before, one keyless row
  // refused every drop that needed fresh keys for its neighbors.
  const arrange = (
    order: readonly string[],
    keysById: ReadonlyMap<string, string | null | undefined>,
    writable: ReadonlySet<string> | undefined,
  ) => {
    if (!writable) return planPinnedReorder({ orderedIds: order, keysById, movedId: activeKey });
    if (!writable.has(activeKey)) return null;
    const assignments = planPinnedReorder({
      orderedIds: order.filter((key) => writable.has(key) || keysById.get(key) != null),
      keysById,
      movedId: activeKey,
    });
    return assignments.every(({ id }) => writable.has(id)) ? assignments : null;
  };
  switch (target.section) {
    case "active": {
      // Like the settled tail: threads can enter a time-ordered inbox, but
      // not be arranged inside it.
      if (input.activeTimeOrdered) {
        return activeSection === "active"
          ? { kind: "none" }
          : {
              kind: "move-active",
              order: null,
              assignments: [],
              unpin: activePinned,
              unsettle: activeSettled,
              unsnooze: activeSection === "snoozed",
            };
      }
      const order = target.activeOrder;
      if (
        activeSection === "active" &&
        order.length === activeOrder.length &&
        order.every((key, index) => key === activeOrder[index])
      ) {
        return { kind: "none" };
      }
      const assignments = arrange(order, activeKeysById, activeReorderableKeys);
      if (assignments === null) return { kind: "none" };
      return {
        kind: "move-active",
        order,
        assignments,
        unpin: activePinned,
        unsettle: activeSettled,
        unsnooze: activeSection === "snoozed",
      };
    }
    case "settled":
      return activeSection === "settled" ? { kind: "none" } : { kind: "settle" };
    case "pinned": {
      const order = target.pinnedOrder;
      // Dropped back where it started: nothing to write.
      if (
        activeSection === "pinned" &&
        order.length === pinnedOrder.length &&
        order.every((key, index) => key === pinnedOrder[index])
      ) {
        return { kind: "none" };
      }
      const assignments = arrange(order, pinnedKeysById, reorderableKeys);
      if (assignments === null) return { kind: "none" };
      if (activeSection === "pinned") {
        return assignments.length === 0
          ? { kind: "none" }
          : { kind: "reorder-pinned", order, assignments };
      }
      return {
        kind: "pin",
        order,
        orderKey: assignments.find((assignment) => assignment.id === activeKey)?.orderKey,
        extraAssignments: activePinned
          ? assignments
          : assignments.filter((assignment) => assignment.id !== activeKey),
      };
    }
  }
}

/** Project a drop's lifecycle fields before sorting its destination. Reusing
    the server's re-entry rules keeps the preview in place when events arrive. */
export function applySidebarThreadDrop<
  T extends Pick<
    SidebarThreadSummary,
    | "pinnedAt"
    | "pinOrderKey"
    | "activeOrderKey"
    | "snoozedAt"
    | "snoozedUntil"
    | "settledAt"
    | "settledOverride"
    | "unsettledAt"
  >,
>(thread: T, section: "pinned" | "active" | "settled", now: string, orderKey?: string | null): T {
  const wasSettled = thread.settledOverride === "settled";
  const awake = { ...thread, snoozedAt: null, snoozedUntil: null };
  if (section === "settled") {
    return {
      ...awake,
      pinnedAt: null,
      pinOrderKey: null,
      activeOrderKey: null,
      settledOverride: "settled",
      settledAt: wasSettled ? (thread.settledAt ?? now) : now,
      unsettledAt: null,
    };
  }
  const resumed = wasSettled
    ? { ...awake, settledOverride: "active" as const, settledAt: null, unsettledAt: now }
    : awake;
  return {
    ...resumed,
    pinnedAt: section === "pinned" ? (thread.pinnedAt ?? now) : null,
    pinOrderKey: section === "pinned" ? (orderKey ?? thread.pinOrderKey) : null,
    ...(section === "active" && orderKey !== undefined ? { activeOrderKey: orderKey } : {}),
  };
}

type SidebarProject = {
  id: string;
  title: string;
  createdAt?: string | undefined;
  updatedAt?: string | undefined;
};

type ScopedSidebarProject = SidebarProject & {
  environmentId: string;
};

type ScopedSidebarThread = ThreadSortInput & {
  environmentId: string;
  projectId: string;
  archivedAt: string | null;
};

type LogicalSidebarProject = SidebarProject & {
  projectKey: string;
  memberProjectRefs: readonly {
    environmentId: string;
    projectId: string;
  }[];
};

export type ThreadTraversalDirection = "previous" | "next";

/**
 * Shared-worktree checks must exclude only successful deletions, never the
 * whole batch. A null result skips an entry that the caller can no longer find.
 */
export async function deleteSelectedThreadEntries<
  TEntry extends { readonly threadKey: string },
>(input: {
  entries: readonly TEntry[];
  delete: (
    entry: TEntry,
    deletedThreadKeys: ReadonlySet<string>,
  ) => Promise<AtomCommandResult<unknown, unknown> | null>;
}) {
  const deletedThreadKeys = new Set<string>();
  let firstFailure: AsyncResult.Failure<unknown, unknown> | null = null;

  for (const entry of input.entries) {
    const result = await input.delete(entry, deletedThreadKeys);
    if (result === null) continue;
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) break;
      firstFailure ??= result;
      continue;
    }
    deletedThreadKeys.add(entry.threadKey);
  }

  return { deletedThreadKeys, firstFailure };
}

export async function archiveSelectedThreadEntries<
  TEntry extends { readonly threadKey: string },
  TResult extends { readonly _tag: "Success" | "Failure" },
>(input: {
  entries: readonly TEntry[];
  archive: (entry: TEntry, onArchived: () => void) => Promise<TResult>;
}): Promise<{
  archivedThreadKeys: readonly string[];
  mutationFailure: Extract<TResult, { readonly _tag: "Failure" }> | null;
  followupFailures: readonly Extract<TResult, { readonly _tag: "Failure" }>[];
}> {
  const archivedThreadKeys: string[] = [];
  const followupFailures: Extract<TResult, { readonly _tag: "Failure" }>[] = [];

  for (const entry of input.entries) {
    let didArchive = false;
    const result = await input.archive(entry, () => {
      didArchive = true;
    });
    if (didArchive || result._tag === "Success") archivedThreadKeys.push(entry.threadKey);
    if (result._tag === "Success") continue;
    const failure = result as Extract<TResult, { readonly _tag: "Failure" }>;
    if (didArchive) {
      followupFailures.push(failure);
      continue;
    }
    return { archivedThreadKeys, mutationFailure: failure, followupFailures };
  }

  return { archivedThreadKeys, mutationFailure: null, followupFailures };
}

export function copyChatIdsMenuItem(count: number) {
  return { id: "copy-chat-ids", label: `Copy chat names and IDs (${count})` } as const;
}

export function buildMultiSelectThreadContextMenuItems(input: {
  count: number;
  copyCount?: number;
  markUnreadCount?: number;
  markReadCount?: number;
  hasRunningThread: boolean;
  threads?: Parameters<typeof archiveActionLabel>[1][];
}): readonly ContextMenuItem<
  "message" | "mark-read" | "mark-unread" | "copy-chat-ids" | "archive" | "delete"
>[] {
  return [
    { id: "message", label: `Message (${input.count})` },
    ...bulkReadMenuItems(input.markReadCount ?? 0, input.markUnreadCount ?? input.count),
    ...(input.copyCount ? [copyChatIdsMenuItem(input.copyCount)] : []),
    {
      id: "archive",
      label: archiveActionLabel(`Archive (${input.count})`, ...(input.threads ?? [])),
      disabled: input.hasRunningThread,
    },
    { id: "delete", label: `Delete (${input.count})`, destructive: true },
  ];
}

export function isSidebarSubagentThread(thread: Pick<SidebarThreadSummary, "lineage">): boolean {
  return thread.lineage.relationshipToParent === "subagent";
}

export function filterSidebarV2VisibleThreads<
  T extends Pick<SidebarThreadSummary, "archivedAt" | "lineage"> & {
    environmentId: string;
    projectId: string;
  },
>(threads: readonly T[], scopedProjectKeys: ReadonlySet<string> | null): T[] {
  return threads.filter(
    (thread) =>
      thread.archivedAt === null &&
      !isSidebarSubagentThread(thread) &&
      (scopedProjectKeys === null ||
        scopedProjectKeys.has(`${thread.environmentId}:${thread.projectId}`)),
  );
}

export function sidebarSearchComputers<
  T extends { environmentId: EnvironmentId; connection: { phase: EnvironmentConnectionPhase } },
>(computers: readonly T[], selectedMachine: string) {
  const selected =
    selectedMachine === "all"
      ? computers
      : computers.filter(({ environmentId }) => environmentId === selectedMachine);
  return {
    computers: selected,
    connectedIds: selected
      .filter(({ connection }) => connection.phase === "connected")
      .map(({ environmentId }) => environmentId),
  };
}

/** Archived chats are searchable from All Chats, within its machine filter. */
export function filterSidebarSearchArchives<
  T extends Pick<SidebarThreadSummary, "archivedAt" | "lineage">,
>(
  threads: readonly T[],
  selectedTab: string,
  selectedMachine: string,
  machineForThread: (thread: T) => string,
): T[] {
  return selectedTab === ALL_CHATS_TAB
    ? threads.filter(
        (thread) =>
          thread.archivedAt !== null &&
          !isSidebarSubagentThread(thread) &&
          (selectedMachine === "all" || machineForThread(thread) === selectedMachine),
      )
    : [];
}

export function getSidebarForkParentThreadId(
  thread: Pick<SidebarThreadSummary, "forkedFrom" | "lineage">,
) {
  if (thread.lineage.relationshipToParent !== "fork") {
    return null;
  }
  return thread.forkedFrom?.type === "run"
    ? thread.forkedFrom.threadId
    : thread.lineage.parentThreadId;
}

export function buildBulkTitleRegenerationContextMenuItem(input: {
  supportedCount: number;
  actionableCount: number;
}): ContextMenuItem<"regenerate-title"> | null {
  if (input.supportedCount === 0) return null;
  if (input.actionableCount === 0) {
    return {
      id: "regenerate-title",
      label: `Regenerating… (${input.supportedCount})`,
      disabled: true,
    };
  }
  return {
    id: "regenerate-title",
    label: `Regenerate titles (${input.actionableCount})`,
  };
}

/**
 * Bulk unpin follows the same "count only what the action will touch" rule
 * as title regeneration: on a mixed selection the label counts the pinned
 * rows alone, and the item disappears when nothing selected is pinned.
 */
export function buildBulkUnpinContextMenuItem(input: {
  pinnedCount: number;
}): ContextMenuItem<"unpin"> | null {
  if (input.pinnedCount === 0) return null;
  return { id: "unpin", label: `Unpin (${input.pinnedCount})` };
}

export interface ThreadStatusPill {
  label:
    | "Working"
    | "Connecting"
    | "Completed"
    | "Needs approval"
    | "Needs you"
    | "Waiting"
    | "Plan Ready";
  colorClass: string;
  dotClass: string;
  pulse: boolean;
}

const THREAD_STATUS_PRIORITY: Record<ThreadStatusPill["label"], number> = {
  "Needs approval": 5,
  "Needs you": 4,
  Working: 3,
  Connecting: 3,
  Waiting: 2.5,
  "Plan Ready": 2,
  Completed: 1,
};

type ThreadStatusInput = Pick<
  SidebarThreadSummary,
  | "hasActionableProposedPlan"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingSubagentRequest"
  | "interactionMode"
  | "latestRun"
  | "runtime"
> & {
  lastVisitedAt?: string | null | undefined;
  pendingBackgroundTasks?: SidebarThreadSummary["pendingBackgroundTasks"] | undefined;
  /** The raw shell, for a turn that only waits; rows built without it keep Working. */
  source?: SidebarThreadSummary["source"] | undefined;
};

const WAITING_PILL: ThreadStatusPill = {
  label: "Waiting",
  colorClass: "text-sidebar-muted-foreground",
  dotClass: "bg-sidebar-muted-foreground",
  pulse: false,
};

export interface ThreadJumpHintVisibilityController {
  sync: (shouldShow: boolean) => void;
  dispose: () => void;
}

export function createThreadJumpHintVisibilityController(input: {
  delayMs: number;
  onVisibilityChange: (visible: boolean) => void;
  setTimeoutFn?: typeof globalThis.setTimeout;
  clearTimeoutFn?: typeof globalThis.clearTimeout;
}): ThreadJumpHintVisibilityController {
  const setTimeoutFn = input.setTimeoutFn ?? globalThis.setTimeout;
  const clearTimeoutFn = input.clearTimeoutFn ?? globalThis.clearTimeout;
  let isVisible = false;
  let timeoutId: NodeJS.Timeout | null = null;

  const clearPendingShow = () => {
    if (timeoutId === null) {
      return;
    }
    clearTimeoutFn(timeoutId);
    timeoutId = null;
  };

  return {
    sync: (shouldShow) => {
      if (!shouldShow) {
        clearPendingShow();
        if (isVisible) {
          isVisible = false;
          input.onVisibilityChange(false);
        }
        return;
      }

      if (isVisible || timeoutId !== null) {
        return;
      }

      timeoutId = setTimeoutFn(() => {
        timeoutId = null;
        isVisible = true;
        input.onVisibilityChange(true);
      }, input.delayMs);
    },
    dispose: () => {
      clearPendingShow();
    },
  };
}

export function useThreadJumpHintVisibility(): {
  showThreadJumpHints: boolean;
  updateThreadJumpHintsVisibility: (shouldShow: boolean) => void;
} {
  const [showThreadJumpHints, setShowThreadJumpHints] = React.useState(false);
  const controllerRef = React.useRef<ThreadJumpHintVisibilityController | null>(null);

  React.useEffect(() => {
    const controller = createThreadJumpHintVisibilityController({
      delayMs: THREAD_JUMP_HINT_SHOW_DELAY_MS,
      onVisibilityChange: (visible) => {
        setShowThreadJumpHints(visible);
      },
      setTimeoutFn: window.setTimeout.bind(window),
      clearTimeoutFn: window.clearTimeout.bind(window),
    });
    controllerRef.current = controller;

    return () => {
      controller.dispose();
      controllerRef.current = null;
    };
  }, []);

  const updateThreadJumpHintsVisibility = React.useCallback((shouldShow: boolean) => {
    controllerRef.current?.sync(shouldShow);
  }, []);

  return {
    showThreadJumpHints,
    updateThreadJumpHintsVisibility,
  };
}

export type SidebarQuickFilter = "all" | "unread" | "needs-you";

/** A plan can be ready for review while a monitor still waits in the background. */
export function sidebarAttentionStatus(
  thread: SidebarThreadSummary,
  status = resolveSidebarThreadStatus(thread),
) {
  return thread.hasActionableProposedPlan && (status === "ready" || status === "waiting")
    ? "plan"
    : status;
}

export function sidebarThreadAttentionLabel(thread: SidebarThreadSummary): string | null {
  const status = sidebarAttentionStatus(thread);
  if (status === "approval") return "Needs approval";
  if (status === "input") return "Needs you";
  if (status === "failed") return "Failed";
  if (status === "limited") return "Usage limit";
  return status === "plan" ? "Plan ready" : null;
}

/** Label for an `input` status row. A chat that asked for a key says so, as on Home and the Board. */
export function resolveSidebarInputStatusLabel(thread: {
  readonly source?: Pick<SidebarThreadSummary["source"], "pendingRuntimeRequest">;
}): string {
  return thread.source?.pendingRuntimeRequest?.id.startsWith(SECRET_REQUEST_TURN_ITEM_ID_PREFIX)
    ? "Needs a key"
    : "Needs you";
}

/** True when a usage-limited chat has a known reset time that has already passed. */
export function isSidebarUsageLimitReset(
  thread: Pick<SidebarThreadSummary, "runtime" | "latestRun" | "updatedAt">,
  nowMs: number,
): boolean {
  const resetAt = thread.runtime?.usageLimitResetAt;
  if (thread.runtime?.lastErrorClass !== "usage_limit" || !resetAt) return false;
  const resetAtMs = Date.parse(resetAt);
  if (Number.isNaN(resetAtMs) || resetAtMs > nowMs) return false;
  const stoppedAtMs = Date.parse(thread.latestRun?.completedAt ?? thread.updatedAt);
  return Number.isNaN(stoppedAtMs) || resetAtMs > stoppedAtMs;
}

/** Concise failure reason for the sidebar hover card; empty string when the chat has no error. */
export function resolveSidebarHoverFailureText(
  thread: Pick<SidebarThreadSummary, "runtime" | "latestRun" | "updatedAt">,
  nowMs: number,
): string {
  if (!thread.runtime?.lastError) return "";
  if (thread.runtime.lastErrorClass === "usage_limit") {
    const resetAt = thread.runtime.usageLimitResetAt;
    if (resetAt) {
      const resetAtMs = Date.parse(resetAt);
      if (!Number.isNaN(resetAtMs)) {
        if (isSidebarUsageLimitReset(thread, nowMs)) return "Limit has reset";
        if (resetAtMs > nowMs) {
          return `Usage limit · Resets ${formatProviderResetTime(resetAt, nowMs)}`;
        }
      }
    }
    return "Usage limit reached";
  }
  return failureText(thread);
}

export function hasUnseenSnoozeWake(
  thread: ThreadSnoozeShell & Pick<SidebarThreadSummary, "lastVisitedAt" | "settledOverride">,
  localLastVisitedAt: string | undefined,
  nowIso: string,
): boolean {
  if (thread.settledOverride === "settled") return false;
  const wokeAt = threadWokeAt(thread, { now: nowIso });
  if (wokeAt === null) return false;
  const wokeAtMs = Date.parse(wokeAt);
  if (Number.isNaN(wokeAtMs)) return false;
  const lastVisitedAt = resolveThreadLastVisitedAt(thread.lastVisitedAt, localLastVisitedAt);
  if (lastVisitedAt === undefined) return true;
  const lastVisitedMs = Date.parse(lastVisitedAt);
  return Number.isNaN(lastVisitedMs) || lastVisitedMs < wokeAtMs;
}

export function sidebarThreadIsUnread(
  thread: SidebarThreadSummary,
  localLastVisitedAt: string | undefined,
  includeLatestMessage = false,
  now = Date.now(),
): boolean {
  return chatIsUnread(thread, localLastVisitedAt, now, includeLatestMessage);
}

/** Filter shell summaries in one pass, before result paging, including
 * chats inside collapsed shelves. Never-visited history stays read. */
export function filterSidebarThreads<T extends SidebarThreadSummary>(
  threads: readonly T[],
  filter: SidebarQuickFilter,
  visits: Readonly<Record<string, string | undefined>>,
  includeLatestMessage = false,
  now = Date.now(),
): {
  readonly threads: readonly T[];
  readonly unreadCount: number;
  readonly needsYouCount: number;
} {
  let unreadCount = 0;
  let needsYouCount = 0;
  const matches: T[] = [];
  for (const thread of threads) {
    // A server read mark, including null, wins. Only older servers need a local lookup.
    const visitedAt =
      thread.lastVisitedAt === undefined
        ? visits[`${thread.environmentId}:${thread.id}`]
        : undefined;
    const unread = sidebarThreadIsUnread(thread, visitedAt, includeLatestMessage, now);
    const needsYou = chatNeedsYou(thread, visitedAt, now);
    if (unread) unreadCount++;
    if (needsYou) needsYouCount++;
    if (filter === "unread" ? unread : filter === "needs-you" && needsYou) matches.push(thread);
  }
  return { threads: filter === "all" ? threads : matches, unreadCount, needsYouCount };
}

export function shouldClearThreadSelectionOnMouseDown(target: HTMLElement | null): boolean {
  if (target === null) return true;
  return !target.closest(THREAD_SELECTION_SAFE_SELECTOR);
}

// A double-click dispatches two `click` events before `dblclick`: the first has
// `detail === 1`, the second `detail === 2`. The second click must not run the
// row's single-click navigation, otherwise double-click-to-rename would also
// navigate. `MouseEvent.detail` is 0 for synthetic/keyboard activations, which
// still count as a normal single activation.
export function isTrailingDoubleClick(detail: number): boolean {
  return detail > 1;
}

function nodeClosest(node: object | null, selector: string): unknown {
  if (node === null || !("closest" in node) || typeof node.closest !== "function") return null;
  return node.closest(selector);
}

/** Clicks on a nested link keep the link's meaning. The row must not treat them as multi-select. */
export function isSidebarNestedLinkClick(target: EventTarget | null): boolean {
  if (target == null || typeof target !== "object") return false;
  if (nodeClosest(target, "a[href]") !== null) return true;
  const parent =
    "parentElement" in target &&
    target.parentElement !== null &&
    typeof target.parentElement === "object"
      ? target.parentElement
      : null;
  return nodeClosest(parent, "a[href]") !== null;
}

// Shift+click on the new thread button creates directly in the current
// project, skipping the command palette's project picker. With a single
// project there is nothing to pick, so a plain click already creates
// immediately and the modifier changes nothing.
export function shouldCreateNewThreadInCurrentProject(
  shiftKey: boolean,
  projectGroupCount: number,
): boolean {
  return shiftKey || projectGroupCount <= 1;
}

export function orderItemsByPreferredIds<TItem, TId>(input: {
  items: readonly TItem[];
  preferredIds: readonly TId[];
  getId: (item: TItem) => TId;
  getPreferenceIds?: (item: TItem) => readonly TId[];
}): TItem[] {
  const { getId, getPreferenceIds, items, preferredIds } = input;
  if (preferredIds.length === 0) {
    return [...items];
  }

  const indexesByPreferenceId = new Map<TId, number[]>();
  for (const [index, item] of items.entries()) {
    const preferenceIds = getPreferenceIds?.(item) ?? [getId(item)];
    for (const preferenceId of new Set(preferenceIds)) {
      const indexes = indexesByPreferenceId.get(preferenceId);
      if (indexes) {
        indexes.push(index);
      } else {
        indexesByPreferenceId.set(preferenceId, [index]);
      }
    }
  }

  const emittedIndexes = new Set<number>();
  const ordered = preferredIds.flatMap((id) => {
    const index = indexesByPreferenceId
      .get(id)
      ?.find((candidate) => !emittedIndexes.has(candidate));
    if (index === undefined) {
      return [];
    }
    emittedIndexes.add(index);
    return [items[index]!];
  });
  const remaining = items.filter((_, index) => !emittedIndexes.has(index));
  return [...ordered, ...remaining];
}

export function getSidebarThreadIdsToPrewarm<TThreadId>(
  visibleThreadIds: readonly TThreadId[],
  limit = SIDEBAR_THREAD_PREWARM_LIMIT,
): TThreadId[] {
  return visibleThreadIds.slice(0, Math.max(0, limit));
}

export function resolveAdjacentThreadId<T>(input: {
  threadIds: readonly T[];
  currentThreadId: T | null;
  direction: ThreadTraversalDirection;
}): T | null {
  const { currentThreadId, direction, threadIds } = input;

  if (threadIds.length === 0) {
    return null;
  }

  if (currentThreadId === null) {
    return direction === "previous" ? (threadIds.at(-1) ?? null) : (threadIds[0] ?? null);
  }

  const currentIndex = threadIds.indexOf(currentThreadId);
  if (currentIndex === -1) {
    return null;
  }

  if (direction === "previous") {
    return currentIndex > 0 ? (threadIds[currentIndex - 1] ?? null) : null;
  }

  return currentIndex < threadIds.length - 1 ? (threadIds[currentIndex + 1] ?? null) : null;
}

export function isContextMenuPointerDown(input: {
  button: number;
  ctrlKey: boolean;
  isMac: boolean;
}): boolean {
  if (input.button === 2) return true;
  return input.isMac && input.button === 0 && input.ctrlKey;
}

export function resolveThreadRowClassName(input: {
  isActive: boolean;
  isSelected: boolean;
}): string {
  const baseClassName =
    "h-8 w-full translate-x-0 cursor-pointer justify-start rounded-md px-2 text-left text-sm select-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring";

  if (input.isSelected && input.isActive) {
    return cn(
      baseClassName,
      "bg-sidebar-row-active text-sidebar-foreground font-medium hover:bg-sidebar-row-active hover:text-sidebar-foreground",
    );
  }

  if (input.isSelected) {
    return cn(
      baseClassName,
      "bg-sidebar-row-selected text-sidebar-foreground hover:bg-sidebar-row-active hover:text-sidebar-foreground",
    );
  }

  if (input.isActive) {
    return cn(
      baseClassName,
      "bg-sidebar-row-active text-sidebar-foreground font-medium hover:bg-sidebar-row-active hover:text-sidebar-foreground",
    );
  }

  return cn(
    baseClassName,
    "text-sidebar-muted-foreground/80 hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
  );
}

// ── Sidebar v2 status model ─────────────────────────────────────────
// Unread completion is tracked separately from a chat's status: it describes whether a ready
// thread needs attention, not what the thread is currently doing.
export type SidebarThreadStatus = ChatStatus;

export function shouldRecedeSidebarThread(input: {
  status: SidebarThreadStatus;
  isUnread: boolean;
  isWoke: boolean;
  isActive: boolean;
  isSelected: boolean;
}): boolean {
  if (input.isActive || input.isSelected || input.status === "input") return false;
  if (input.status === "working" || input.status === "waiting") return true;
  if (input.status === "ready" || input.status === "approval") {
    return !input.isUnread && !input.isWoke;
  }
  return false;
}

/** A cached active run (or paused team) cannot report progress while its environment is away. */
export function resolveSidebarDisplayStatus(
  status: SidebarThreadStatus,
  phase: EnvironmentConnectionPhase | undefined,
  checking = false,
  pausedTeam = false,
) {
  if (status !== "working" && status !== "waiting" && !(status === "ready" && pausedTeam)) {
    return status;
  }
  return connectionWorkStatus(phase, checking) ?? status;
}

/**
 * Whether a thread folds into the Settled shelf. A settled thread with a
 * turn in flight or waiting on you stays in the list until it is quiet, as
 * on iPhone, so its status is never hidden in a collapsed shelf.
 */
export function belongsInSidebarSettledShelf(
  thread: ChatStatusInput & Pick<SidebarThreadSummary, "settledOverride">,
  supportsSettlement: boolean,
): boolean {
  return supportsSettlement && isChatOnSettledShelf(thread);
}

/**
 * When the user or the agent last did something in a thread. The row's time
 * label reads this too, so the label and the order can't disagree.
 */
export function sidebarSessionActivityAt(
  thread: Pick<
    ChatOrderInput,
    "createdAt" | "updatedAt" | "latestUserMessageAt" | "latestRun" | "unsettledAt"
  >,
): string | null {
  return resolveThreadSearchActivityAt(thread);
}

/** The chat list's order; the phone draws the same one (`chatPlace`). */
export function sortSidebarSessions<T extends ChatOrderInput>(
  threads: readonly T[],
  options?: {
    /** Keeps a chat with those waiting on you, such as the one being read. */
    readonly holdsNeedsYou?: (thread: T) => boolean;
    /** Enables the settle delay; without it a finished turn counts at once. */
    readonly nowMs?: number;
    /** Browser-local visit fallback for pre-tracking servers where `lastVisitedAt` is absent. */
    readonly localLastVisitedAt?: (thread: T) => string | undefined;
  },
): T[] {
  return threads
    .map((thread) => ({
      thread,
      place: chatPlace(thread, {
        held: options?.holdsNeedsYou?.(thread) === true,
        nowMs: options?.nowMs,
        localLastVisitedAt: options?.localLastVisitedAt?.(thread),
      }),
    }))
    .sort(
      (left, right) =>
        compareChatPlaces(left.place, right.place) ||
        left.thread.id.localeCompare(right.thread.id) ||
        left.thread.environmentId.localeCompare(right.thread.environmentId),
    )
    .map(({ thread }) => thread);
}

export {
  holdOrderedItems as holdSidebarOrder,
  joinHeldOrder,
} from "@t3tools/client-runtime/state/thread-sort";

export type SidebarV2TopStatusKind =
  | "approval"
  | "done"
  | "failed"
  | "limited"
  | "input"
  | "waiting"
  | "woke"
  | "working";

export function resolveSidebarV2TopStatus(input: {
  readonly status: SidebarThreadStatus;
  readonly isUnread: boolean;
  readonly isWoke: boolean;
}): SidebarV2TopStatusKind | null {
  if (input.status === "working") {
    return "working";
  }
  if (input.status === "waiting") {
    return "waiting";
  }
  if (input.status === "approval") {
    return "approval";
  }
  if (input.status === "input") {
    return "input";
  }
  if (input.status === "failed" || input.status === "limited") {
    return input.status;
  }
  if (input.isWoke) {
    return "woke";
  }
  return input.isUnread ? "done" : null;
}

export function shouldShowSidebarV2Duration(status: SidebarThreadStatus): boolean {
  return status === "working";
}

/** First VALID timestamp wins: `a ?? b` falls through on null, but a present-
    yet-malformed string must also fall through to the next candidate rather
    than sink the row to the epoch. */
export function firstValidTimestampMs(
  ...candidates: ReadonlyArray<string | null | undefined>
): number {
  for (const candidate of candidates) {
    if (candidate == null) continue;
    const parsed = Date.parse(candidate);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return 0;
}

// The Working section beta folds and orders the inbox the same way on mobile.
export {
  isThreadWorking as isSidebarThreadWorking,
  sortInboxThreadsByReturn,
  sortWorkingThreadsBySend,
} from "@t3tools/client-runtime/state/thread-inbox";

// Pinned-reorder key math and the keyed sort live in client-runtime
// (state/thread-sort) so web and mobile compute identical pinned orders.
export { pinOrderKeyBetween } from "@t3tools/client-runtime/state/thread-sort";
export { sortPinnedThreadsByOrderKey as sortPinnedThreadsForSidebar } from "@t3tools/client-runtime/state/thread-sort";

/**
 * Whether a PR's search terms contain every whitespace-separated token of the
 * query. Search results use this to pick the PR number to show, so it has to
 * accept the multi-token queries the command palette matches on.
 */
export function pullRequestMatchesSearchQuery(
  pullRequest: Parameters<typeof threadPullRequestSearchTerms>[0],
  query: string,
): boolean {
  const normalizedQuery = normalizeSearchText(query);
  if (normalizedQuery.length === 0) return false;
  const haystack = normalizeSearchText(threadPullRequestSearchTerms(pullRequest).join(" "));
  return normalizedQuery.split(" ").every((token) => haystack.includes(token));
}

export function filterSidebarProjectScopeItems<TItem extends { readonly value: string }>(input: {
  items: readonly TItem[];
  query: string;
  matches: (item: TItem, query: string) => boolean;
}): readonly TItem[] {
  const query = input.query.trim();
  if (query.length === 0) return input.items;
  return input.items.filter((item) => item.value !== "all" && input.matches(item, query));
}

export interface SidebarProjectScopeMenuState {
  readonly open: boolean;
  readonly query: string;
}

export type SidebarProjectScopeMenuAction =
  | { readonly type: "query-changed"; readonly query: string }
  | { readonly type: "open-changed"; readonly open: boolean }
  | { readonly type: "project-settings-opened" };

export function reduceSidebarProjectScopeMenuState(
  state: SidebarProjectScopeMenuState,
  action: SidebarProjectScopeMenuAction,
): SidebarProjectScopeMenuState {
  switch (action.type) {
    case "query-changed":
      return { ...state, query: action.query };
    case "open-changed":
      return { open: action.open, query: "" };
    case "project-settings-opened":
      return { open: false, query: "" };
  }
}

/** The timestamp a working thread's elapsed label counts from: when its
    current work started (request time until adoption). Background wakes do
    not reset it. Malformed timestamps fall through to the next candidate. */
export function resolveWorkingStartedAt(
  thread: Pick<SidebarThreadSummary, "latestRun" | "runtime">,
): string | null {
  return resolveThreadWorkingStartedAt(thread);
}

// The Quiet rule is shared with the phone's chat list.
export {
  QUIET_TURN_AFTER_MS as SIDEBAR_QUIET_AFTER_MS,
  msUntilQuietTurn as msUntilQuiet,
} from "@t3tools/shared/chatControls";
export { resolveThreadLastActivityAt as resolveLastActivityAt } from "@t3tools/client-runtime/state/models";

/** Quantize elapsed duration to the unit shown by `formatWorkingDurationLabel` so callers stop re-rendering every second after 1m. */
export function workingDurationShownMs(elapsedMs: number): number {
  const seconds = Number.isFinite(elapsedMs) ? Math.max(0, Math.floor(elapsedMs / 1000)) : 0;
  return seconds < 60 ? seconds * 1000 : Math.floor(seconds / 60) * 60_000;
}

export function formatWorkingDurationLabel(elapsedMs: number): string {
  const seconds = Number.isFinite(elapsedMs) ? Math.max(0, Math.floor(elapsedMs / 1000)) : 0;
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** The legacy sidebar's pills, on the same theme tokens as the default sidebar's status labels. */
export function resolveThreadStatusPill(input: {
  thread: ThreadStatusInput;
}): ThreadStatusPill | null {
  const { thread } = input;

  if (thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval") {
    return {
      label: "Needs approval",
      colorClass: "text-warning-foreground",
      dotClass: "bg-warning",
      pulse: false,
    };
  }

  if (thread.hasPendingUserInput || thread.pendingSubagentRequest === "user_input") {
    return {
      label: "Needs you",
      colorClass: "text-attention-foreground",
      dotClass: "bg-attention-foreground",
      pulse: false,
    };
  }

  if (
    thread.runtime?.status === "running" ||
    thread.runtime?.status === "waiting" ||
    // A failed turn that is tried again by itself.
    thread.runtime?.retryAt !== undefined
  ) {
    // A turn that only waits (a sleep, or other chats) is calm, as after its turn.
    if (thread.source !== undefined && turnWait(thread.source) !== null) return WAITING_PILL;
    return {
      label: "Working",
      colorClass: "text-info-foreground/80",
      dotClass: "bg-info",
      pulse: true,
    };
  }

  if (
    thread.runtime?.status === "preparing" ||
    thread.runtime?.status === "starting" ||
    thread.runtime?.status === "queued"
  ) {
    return {
      label: "Connecting",
      colorClass: "text-info-foreground/80",
      dotClass: "bg-info",
      pulse: true,
    };
  }

  const hasPlanReadyPrompt =
    !thread.hasPendingUserInput &&
    thread.interactionMode === "plan" &&
    isLatestRunSettled(thread.latestRun, thread.runtime) &&
    thread.hasActionableProposedPlan;
  if (hasPlanReadyPrompt) {
    return {
      label: "Plan Ready",
      colorClass: "text-violet-600 dark:text-violet-300/90",
      dotClass: "bg-violet-500 dark:bg-violet-300/90",
      pulse: false,
    };
  }

  if (backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? [])) {
    return WAITING_PILL;
  }

  if (
    thread.runtime?.status !== "failed" &&
    thread.latestRun?.status !== "failed" &&
    chatIsUnread(thread, undefined, Date.now())
  ) {
    return {
      label: "Completed",
      colorClass: "text-success-foreground",
      dotClass: "bg-success",
      pulse: false,
    };
  }

  return null;
}

export function resolveProjectStatusIndicator(
  statuses: ReadonlyArray<ThreadStatusPill | null>,
): ThreadStatusPill | null {
  let highestPriorityStatus: ThreadStatusPill | null = null;

  for (const status of statuses) {
    if (status === null) continue;
    if (
      highestPriorityStatus === null ||
      THREAD_STATUS_PRIORITY[status.label] > THREAD_STATUS_PRIORITY[highestPriorityStatus.label]
    ) {
      highestPriorityStatus = status;
    }
  }

  return highestPriorityStatus;
}

/**
 * Another chat to open in place of a deleted one: never one put away as settled, snoozed or
 * archived, and never a subagent, which has no row.
 */
export function getFallbackThreadIdAfterDelete<
  T extends Pick<
    Thread,
    | "id"
    | "projectId"
    | "createdAt"
    | "updatedAt"
    | "lineage"
    | "archivedAt"
    | "settledOverride"
    | "snoozedUntil"
  > &
    ThreadSortInput,
>(input: {
  threads: readonly T[];
  deletedThreadId: T["id"];
  sortOrder: SidebarThreadSortOrder;
  deletedThreadIds?: ReadonlySet<T["id"]>;
  now: string;
}): T["id"] | null {
  const { deletedThreadId, deletedThreadIds, now, sortOrder, threads } = input;
  const deletedThread = threads.find((thread) => thread.id === deletedThreadId);
  if (!deletedThread) {
    return null;
  }

  return (
    sortThreads(
      threads.filter(
        (thread) =>
          thread.projectId === deletedThread.projectId &&
          thread.id !== deletedThreadId &&
          !deletedThreadIds?.has(thread.id) &&
          thread.archivedAt === null &&
          thread.settledOverride !== "settled" &&
          !effectiveSnoozed(thread, { now }) &&
          !isSidebarSubagentThread(thread),
      ),
      sortOrder,
    )[0]?.id ?? null
  );
}
export function getProjectSortTimestamp(
  project: SidebarProject,
  projectThreads: readonly ThreadSortInput[],
  sortOrder: Exclude<SidebarProjectSortOrder, "manual">,
): number {
  if (projectThreads.length > 0) {
    return projectThreads.reduce(
      (latest, thread) => Math.max(latest, getThreadSortTimestamp(thread, sortOrder)),
      Number.NEGATIVE_INFINITY,
    );
  }

  if (sortOrder === "created_at") {
    return toSortableTimestamp(project.createdAt) ?? Number.NEGATIVE_INFINITY;
  }
  return toSortableTimestamp(project.updatedAt ?? project.createdAt) ?? Number.NEGATIVE_INFINITY;
}

function sortProjectsByActivity<TProject extends SidebarProject>(
  projects: readonly TProject[],
  sortOrder: SidebarProjectSortOrder,
  getProjectThreads: (project: TProject) => readonly ThreadSortInput[],
  compareTies: (left: TProject, right: TProject) => number,
): TProject[] {
  if (sortOrder === "manual") {
    return [...projects];
  }

  // Each project's timestamp walks all of its threads, so compute it once
  // per project instead of once per comparison.
  return projects
    .map((project) => ({
      project,
      timestamp: getProjectSortTimestamp(project, getProjectThreads(project), sortOrder),
    }))
    .sort((left, right) => {
      const byTimestamp =
        right.timestamp === left.timestamp ? 0 : right.timestamp > left.timestamp ? 1 : -1;
      return byTimestamp || compareTies(left.project, right.project);
    })
    .map(({ project }) => project);
}

export function sortProjectsForSidebar<
  TProject extends SidebarProject,
  TThread extends Pick<Thread, "projectId" | "createdAt" | "updatedAt"> & ThreadSortInput,
>(
  projects: readonly TProject[],
  threads: readonly TThread[],
  sortOrder: SidebarProjectSortOrder,
): TProject[] {
  const threadsByProjectId = new Map<string, TThread[]>();
  for (const thread of threads) {
    const existing = threadsByProjectId.get(thread.projectId) ?? [];
    existing.push(thread);
    threadsByProjectId.set(thread.projectId, existing);
  }

  return sortProjectsByActivity(
    projects,
    sortOrder,
    (project) => threadsByProjectId.get(project.id) ?? [],
    (left, right) => left.title.localeCompare(right.title) || left.id.localeCompare(right.id),
  );
}

export function sortLogicalProjectsForSidebar<
  TProject extends LogicalSidebarProject,
  TThread extends ScopedSidebarThread,
>(
  projects: readonly TProject[],
  threads: readonly TThread[],
  sortOrder: SidebarProjectSortOrder,
): TProject[] {
  const groupKeyByProjectRef = new Map(
    projects.flatMap((project) =>
      project.memberProjectRefs.map(
        (projectRef) =>
          [`${projectRef.environmentId}\0${projectRef.projectId}`, project.projectKey] as const,
      ),
    ),
  );
  const threadsByProjectKey = new Map<string, TThread[]>();
  for (const thread of threads) {
    if (thread.archivedAt !== null) continue;
    const projectKey = groupKeyByProjectRef.get(`${thread.environmentId}\0${thread.projectId}`);
    if (!projectKey) continue;
    const existing = threadsByProjectKey.get(projectKey);
    if (existing) {
      existing.push(thread);
    } else {
      threadsByProjectKey.set(projectKey, [thread]);
    }
  }

  return sortProjectsByActivity(
    projects,
    sortOrder,
    (project) => threadsByProjectKey.get(project.projectKey) ?? [],
    (left, right) =>
      left.title.localeCompare(right.title) || left.projectKey.localeCompare(right.projectKey),
  );
}

export function sortSidebarV2ProjectGroups<
  TProject extends LogicalSidebarProject,
  TThread extends ScopedSidebarThread & Pick<SidebarThreadSummary, "lineage">,
>(
  projects: readonly TProject[],
  threads: readonly TThread[],
  sortOrder: SidebarProjectSortOrder,
): TProject[] {
  return sortLogicalProjectsForSidebar(
    projects,
    filterSidebarV2VisibleThreads(threads, null),
    sortOrder,
  );
}

/**
 * Sorts the cross-environment project collection used by landing surfaces.
 * Project ids are only unique within an environment, and archived threads
 * must not make a project appear recently active.
 */
export function sortScopedProjectsForSidebar<
  TProject extends ScopedSidebarProject,
  TThread extends ScopedSidebarThread,
>(
  projects: readonly TProject[],
  threads: readonly TThread[],
  sortOrder: SidebarProjectSortOrder,
): TProject[] {
  const scopedKey = (environmentId: string, projectId: string) =>
    `${environmentId}\u0000${projectId}`;
  const threadsByProject = new Map<string, TThread[]>();
  for (const thread of threads) {
    if (thread.archivedAt !== null) {
      continue;
    }
    const key = scopedKey(thread.environmentId, thread.projectId);
    const existing = threadsByProject.get(key) ?? [];
    existing.push(thread);
    threadsByProject.set(key, existing);
  }

  return sortProjectsByActivity(
    projects,
    sortOrder,
    (project) => threadsByProject.get(scopedKey(project.environmentId, project.id)) ?? [],
    (left, right) =>
      left.title.localeCompare(right.title) ||
      left.environmentId.localeCompare(right.environmentId) ||
      left.id.localeCompare(right.id),
  );
}

export function rankSidebarSearchResults<
  T extends {
    readonly environmentId: EnvironmentId;
    readonly id: ThreadId;
    readonly source?: Pick<OrchestrationV2ThreadShell, "movedFrom" | "movedTo">;
  } & Parameters<typeof resolveThreadSearchActivityAt>[0] &
    Parameters<typeof threadSearchContextTerms>[0],
>(input: {
  readonly query: string;
  readonly matches: ReadonlyArray<EnvironmentThreadSearchMatch>;
  readonly known: ReadonlyArray<T>;
  readonly privacy?: boolean;
  readonly heldKeys?: readonly string[] | null;
  readonly projectOf?: (thread: T) => Parameters<typeof threadSearchContextTerms>[1];
  readonly projectNamesOf?: (thread: T) => readonly string[] | undefined;
}): Array<T | EnvironmentThreadSearchMatch> {
  const ranked = mergeThreadSearchResults({
    query: input.query,
    threads: input.known,
    matches: input.matches,
    keyOf: (thread) =>
      threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
    titleOf: (thread) => displayThreadTitle(thread.title),
    activityAt: resolveThreadSearchActivityAt,
    contextTerms: (thread) => {
      const terms = threadSearchContextTerms(thread, input.projectOf?.(thread));
      if (input.privacy) terms.push(privacyLabel(true, "Chat", thread.id, ""));
      // A named local folder can have no repository identity. Scratch chats have no label.
      const names = input.projectNamesOf?.(thread);
      if (names) {
        for (const name of names) {
          if (name && !terms.includes(name)) terms.push(name);
        }
      }
      return terms;
    },
    movesOf: (thread) => thread.source,
    fromMatch: (match) => match,
  });
  // Keep fresh rows and snippets, but insert late arrivals after what the pointer can reach.
  if (!input.heldKeys?.length) return ranked;
  return orderItemsByPreferredIds({
    items: ranked,
    preferredIds: input.heldKeys,
    getId: (row) =>
      scopedThreadKey(scopeThreadRef(row.environmentId, "id" in row ? row.id : row.threadId)),
  });
}

export interface SidebarThreadCapabilities {
  readonly threadSettlement: boolean;
  readonly threadSnooze: boolean;
  readonly threadActiveReorder: boolean;
  readonly threadPinning: boolean;
  readonly threadPinReorder: boolean;
}

export function deriveSidebarThreadCapabilitiesSignature(
  serverConfigs: ReadonlyMap<
    EnvironmentId,
    { readonly environment: { readonly capabilities: Partial<SidebarThreadCapabilities> } }
  >,
): string {
  const entries: Array<readonly [EnvironmentId, number]> = [];
  for (const [envId, config] of serverConfigs) {
    const c = config.environment.capabilities;
    const mask =
      (c.threadSettlement ? 1 : 0) |
      (c.threadSnooze ? 2 : 0) |
      (c.threadActiveReorder ? 4 : 0) |
      (c.threadPinning ? 8 : 0) |
      (c.threadPinReorder ? 16 : 0);
    entries.push([envId, mask]);
  }
  return entries.length === 0 ? "" : JSON.stringify(entries);
}

export function parseSidebarThreadCapabilities(
  signature: string,
): ReadonlyMap<EnvironmentId, SidebarThreadCapabilities> {
  const map = new Map<EnvironmentId, SidebarThreadCapabilities>();
  if (!signature) return map;
  const entries = JSON.parse(signature) as ReadonlyArray<readonly [EnvironmentId, number]>;
  for (const [envId, mask] of entries) {
    map.set(envId, {
      threadSettlement: (mask & 1) !== 0,
      threadSnooze: (mask & 2) !== 0,
      threadActiveReorder: (mask & 4) !== 0,
      threadPinning: (mask & 8) !== 0,
      threadPinReorder: (mask & 16) !== 0,
    });
  }
  return map;
}

/**
 * The row status slot's identity. Within one identity a status change crossfades; across
 * identities the slot remounts, so the old label is gone at once. A timestamp never fades
 * into a status, and a failure never lingers beside the run that replaced it.
 */
export function statusSlotIdentity(icon: string | null): "timestamp" | "failed" | "status" {
  if (icon === null) return "timestamp";
  return icon === "failed" ? "failed" : "status";
}

/** Drag listeners that ignore a press while `isPaused`, so pausing never replaces them. */
export function pausableListeners(
  listeners: DraggableSyntheticListeners,
  isPaused: () => boolean,
): DraggableSyntheticListeners {
  if (listeners === undefined) return undefined;
  return Object.fromEntries(
    Object.entries(listeners).map(([name, handler]) => [
      name,
      (event: unknown) => {
        if (!isPaused()) handler(event);
      },
    ]),
  );
}

export interface CollapsedGroupStatus {
  readonly kind: "input" | "approval" | "limited" | "failed" | "done" | "working" | "waiting";
  readonly label: string;
  readonly className: string;
}

const COLLAPSED_GROUP_STATUS_RANK: Readonly<
  Record<CollapsedGroupStatus["kind"], { readonly rank: number; readonly className: string }>
> = {
  input: { rank: 0, className: "text-attention-foreground" },
  approval: { rank: 1, className: "text-warning-foreground" },
  limited: { rank: 2, className: "text-warning-foreground" },
  failed: { rank: 3, className: "text-error-foreground" },
  done: { rank: 4, className: "text-success-foreground" },
  working: { rank: 5, className: "text-info-foreground/80" },
  waiting: { rank: 6, className: "text-muted-foreground" },
};

/**
 * The most urgent row status among a collapsed sidebar group's members, matching
 * SSHCode's row colors and urgency order. Returns null when every member is idle and read.
 */
export function resolveCollapsedGroupStatus(
  members: ReadonlyArray<
    Pick<
      SidebarThreadSummary,
      | "environmentId"
      | "id"
      | "hasPendingApprovals"
      | "hasPendingUserInput"
      | "pendingSubagentRequest"
      | "runtime"
      | "lastVisitedAt"
      | "latestRun"
      | "updatedAt"
      | "lineage"
      | "goal"
    >
  >,
  localLastVisitedAtById: Readonly<Record<string, string | undefined>>,
  nowMs?: number,
): CollapsedGroupStatus | null {
  let best: (CollapsedGroupStatus & { readonly rank: number }) | null = null;
  for (const thread of members) {
    const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    const lastVisitedAt = resolveThreadLastVisitedAt(
      thread.lastVisitedAt,
      localLastVisitedAtById[key],
    );
    const status = resolveSidebarThreadStatus(thread);
    let kind: CollapsedGroupStatus["kind"] | null = null;
    let label = "";
    if (status === "input") {
      kind = "input";
      label = "Needs you";
    } else if (status === "approval") {
      kind = "approval";
      label = "Approval";
    } else if (status === "limited") {
      if (nowMs === undefined || failureNeedsYou({ ...thread, lastVisitedAt }, nowMs)) {
        kind = "limited";
        label =
          nowMs !== undefined && isSidebarUsageLimitReset(thread, nowMs)
            ? "Limit reset"
            : "Limited";
      }
    } else if (status === "failed") {
      if (nowMs === undefined || failureNeedsYou({ ...thread, lastVisitedAt }, nowMs)) {
        kind = "failed";
        label = "Failed";
      }
    } else if (status === "working") {
      kind = "working";
      label = thread.goal?.status === "active" ? "Goal" : "Working";
    } else if (status === "waiting") {
      kind = "waiting";
      label = "Waiting";
    } else if (chatIsUnread(thread, localLastVisitedAtById[key], nowMs ?? Date.now())) {
      kind = "done";
      label = "Done";
    }
    if (kind === null) continue;
    const { rank, className } = COLLAPSED_GROUP_STATUS_RANK[kind];
    if (best === null || rank < best.rank) {
      best = { kind, label, className, rank };
    }
  }
  return best === null ? null : { kind: best.kind, label: best.label, className: best.className };
}

/**
 * The order keys of every listed chat, for planning a drop. Only a drag reads them, and the list
 * changes several times a second while agents work, so each map is built when it is asked for.
 */
export function sidebarOrderKeys(
  threads: ReadonlyArray<
    Pick<EnvironmentThreadShell, "environmentId" | "id" | "pinOrderKey" | "activeOrderKey">
  >,
) {
  const keysBy = (field: "pinOrderKey" | "activeOrderKey") => {
    let keys: ReadonlyMap<string, string | null> | undefined;
    return () =>
      (keys ??= new Map(
        threads.map((thread) => [
          scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
          thread[field] ?? null,
        ]),
      ));
  };
  return { pinned: keysBy("pinOrderKey"), active: keysBy("activeOrderKey") };
}

/** Keepers for the lists the sidebar derives from its chats on every update of any chat. */
export function createSidebarListKeepers<Thread>() {
  const list = <T>() => createKeeper<readonly T[]>(arrayElementsEqual);
  return {
    visible: list<Thread>(),
    pinned: list<Thread>(),
    active: list<Thread>(),
    working: list<Thread>(),
    snoozed: list<Thread>(),
    settled: list<Thread>(),
    archived: list<Thread>(),
    orderedKeys: list<string>(),
    machineIds: list<string>(),
    machines:
      createKeeper<readonly (DiscordMachine & { id: EnvironmentThreadShell["environmentId"] })[]>(
        sameFlatEntries,
      ),
    items: createKeeper<readonly SidebarListItem[]>(sameFlatEntries),
  };
}
