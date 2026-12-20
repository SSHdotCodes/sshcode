import type { AppSymbolName } from "../../components/AppSymbol";
import type { StatusAccessoryItem } from "../../lib/statusAccessoryItems";
import type { WorkspaceConnectionState } from "../../state/workspaceModel";
import { STATUS_RING_LIMIT } from "../usage/limitsGlance";

export const STATUS_ACCESSORY_ITEM_INFO: Record<
  StatusAccessoryItem,
  { readonly title: string; readonly description: string; readonly icon: AppSymbolName }
> = {
  limits: {
    title: "Usage limits",
    description: "A ring per signed-in agent with the share used of its tightest limit.",
    icon: "chart.bar.xaxis",
  },
  connection: {
    title: "Connection",
    description: "Slow connections and connection problems with your computer.",
    icon: "wifi",
  },
  working: {
    title: "Working",
    description: "How many sessions are working right now.",
    icon: "bolt.circle",
  },
  needsYou: {
    title: "Needs you",
    description: "Sessions waiting on an approval or an answer.",
    icon: "bell.badge",
  },
  nextReset: {
    title: "Next reset",
    description: "When the tightest usage limit resets.",
    icon: "arrow.clockwise",
  },
};

export type ConnectionSummary = "connected" | "connecting" | "offline" | "none";

/** The one word the capsule says about the computers this phone talks to. */
export function summarizeConnection(state: WorkspaceConnectionState): ConnectionSummary {
  if (!state.hasConnections) return "none";
  if (state.networkStatus === "offline") return "offline";
  if (state.connectionState === "connected") return "connected";
  if (state.hasConnectingEnvironment || state.isLoadingConnections) return "connecting";
  return "offline";
}

/**
 * Items left to right while they fit the capsule; the rest drop off the end,
 * so a narrow phone keeps the first choices instead of clipping all of them.
 */
export function fitStatusAccessoryItems<T>(
  items: readonly T[],
  widthOf: (item: T) => number,
  available: number,
  gap: number,
): T[] {
  const shown: T[] = [];
  let used = 0;
  for (const item of items) {
    const width = widthOf(item) + (shown.length === 0 ? 0 : gap);
    if (used + width > available) break;
    shown.push(item);
    used += width;
  }
  return shown;
}

const STRIP_RING_HEIGHT = 38;
const MIN_STRIP_RING_HEIGHT = 28;
export const STRIP_MORE_HEIGHT = 32;
export const STRIP_PADDING = 4;
// A tall Live Activity moves Back or New Chat down to 306 pt. It can
// appear while this app is open, without changing the window insets.
const STRIP_TOP = 306 + 14;
const STRIP_SWITCH_BOTTOM = 148;

/** Rank and mount the accounts once for the fully expanded strip. */
export function statusStripLayout(height: number, top = STRIP_TOP) {
  const room = height - top - STRIP_SWITCH_BOTTOM - 2 * STRIP_PADDING - STRIP_MORE_HEIGHT;
  if (!Number.isFinite(room) || room < 0) return null;
  const limit = Math.min(STATUS_RING_LIMIT, Math.floor(room / MIN_STRIP_RING_HEIGHT));
  const ringHeight = limit
    ? Math.min(STRIP_RING_HEIGHT, Math.floor(room / limit))
    : STRIP_RING_HEIGHT;
  return { limit, ringHeight };
}

/** The tab switch gives up its space as the keyboard rises. Follow the
 * native gesture in both directions, including a cancelled dismissal. */
export function statusStripFrame(
  height: number,
  count: number,
  ringHeight: number,
  keyboardHeight: number,
  progress: number,
  top = STRIP_TOP,
) {
  "worklet";
  const fraction = Math.max(0, Math.min(1, progress));
  const bottom = Math.max(
    STRIP_SWITCH_BOTTOM,
    keyboardHeight + 12,
    STRIP_SWITCH_BOTTOM * (1 - fraction) + keyboardHeight + 12 * fraction,
  );
  const expanded = 2 * STRIP_PADDING + count * ringHeight + STRIP_MORE_HEIGHT;
  const room = Math.max(0, height - bottom - top);
  // The keyboard can stop a few points short of a second full row.
  // Interpolate toward whole, centred rows, even when dismissal reverses.
  let cell = ringHeight;
  let inset = 0;
  if (fraction > 0 && count > 0) {
    const keyboard = keyboardHeight / fraction;
    const available =
      height - Math.max(STRIP_SWITCH_BOTTOM, keyboard + 12) - top - 2 * STRIP_PADDING;
    if (available >= MIN_STRIP_RING_HEIGHT && available < expanded - 2 * STRIP_PADDING) {
      const rows = Math.min(count, Math.floor(available / MIN_STRIP_RING_HEIGHT));
      const fitted = Math.min(STRIP_RING_HEIGHT, available / rows);
      cell += (fitted - cell) * fraction;
      inset = Math.max(0, (available - rows * fitted) / 2) * fraction;
    }
  }
  return { bottom, height: Math.min(room, expanded), cell, inset };
}

export function statusStripReveal(height: number, index: number, cell: number, size = cell) {
  "worklet";
  const end = 2 * STRIP_PADDING + index * cell + size;
  // A fitted third of the available space may round a fraction short.
  return end - height < 0.01 ? 1 : Math.max(0, 1 + (height - end) / 12);
}

// Keep the 24 pt drawing intact. Compact pills can tighten the space around
// each icon, with a separate target for all the plans that did not fit.
const MIN_RING_CELL = 28;
const RING_CELL = 32;

export function statusRingLayout(width: number, count: number, inline = false, otherItems = 0) {
  const measured = Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0;
  const padding = Math.min(inline || measured < 240 ? 10 : 16, Math.floor(measured / 6));
  const available = measured - 2 * padding;
  // A connection alert or a chosen counter can share the first page if
  // there is still room to open usage. Otherwise keep each item intact.
  const budget = available - otherItems >= RING_CELL ? available - otherItems : available;
  const allFit = count <= STATUS_RING_LIMIT && count * MIN_RING_CELL <= budget;
  const moreWidth = allFit ? 0 : Math.min(budget, RING_CELL);
  const limit = Math.min(
    STATUS_RING_LIMIT,
    count,
    Math.floor((budget - moreWidth) / MIN_RING_CELL),
  );
  const cell = limit ? Math.min(RING_CELL, Math.floor((budget - moreWidth) / limit)) : 0;
  return { limit, cell, moreWidth, available, used: limit * cell + moreWidth };
}

/** Each custom item stays whole when the row is swiped. A group of rings
 * occupies one item, including its link to all usage limits. */
export function statusAccessoryPages<T>(
  items: readonly T[],
  widthOf: (item: T) => number,
  available: number,
  gap: number,
) {
  const pages: T[][] = [];
  if (available <= 0) return pages;
  let start = 0;
  while (start < items.length) {
    const rest = items.slice(start);
    const page = fitStatusAccessoryItems(
      rest,
      (item) => Math.min(available, widthOf(item)),
      available,
      gap,
    );
    pages.push(page);
    start += page.length;
  }
  return pages;
}
