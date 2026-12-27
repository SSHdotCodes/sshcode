import type {
  ProviderUsageLimitsUpdate,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

const MINUTE_MS = 60_000;
const RESET_WOBBLE_MS = 5_000;
/** Allow the same small clock difference as for readings from another computer. */
export const USAGE_CLOCK_SKEW_MS = 5 * MINUTE_MS;

const WINDOW_KIND_ORDER: Record<ServerProviderUsageWindow["kind"], number> = {
  session: 0,
  weekly: 1,
  monthly: 2,
  other: 3,
};

export function clampPercent(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 0;
}

function sortWindows(
  windows: Iterable<ServerProviderUsageWindow>,
): ReadonlyArray<ServerProviderUsageWindow> {
  return [...windows].toSorted(
    (left, right) =>
      WINDOW_KIND_ORDER[left.kind] - WINDOW_KIND_ORDER[right.kind] ||
      left.id.localeCompare(right.id),
  );
}

/**
 * A reset a few seconds before a full minute is that minute, or every label would say 6:59 for
 * 7 AM: providers work it out again each time and land on 6:59:58 as often as on 7:00:00. Never
 * earlier than the provider says, as work goes on by itself at this time.
 */
function atFullMinute(window: ServerProviderUsageWindow): ServerProviderUsageWindow {
  const reset = window.resetsAt === undefined ? Number.NaN : Date.parse(window.resetsAt);
  const missing = MINUTE_MS - (reset % MINUTE_MS);
  return missing <= RESET_WOBBLE_MS
    ? { ...window, resetsAt: DateTime.formatIso(DateTime.makeUnsafe(reset + missing)) }
    : window;
}

export function makeUsageLimits(input: {
  readonly checkedAt: string;
  readonly windows: Iterable<ServerProviderUsageWindow>;
}): ServerProviderUsageLimits {
  return {
    checkedAt: input.checkedAt,
    windows: sortWindows(Array.from(input.windows, atFullMinute)),
  };
}

export function makeUnavailableUsageLimits(input: {
  readonly checkedAt: string;
  readonly reason: "unsupported" | "probeFailed";
  readonly message?: string;
}): ServerProviderUsageLimits {
  return {
    checkedAt: input.checkedAt,
    windows: [],
    unavailable: {
      reason: input.reason,
      ...(input.message ? { message: input.message } : {}),
    },
  };
}

/**
 * Whether two readings name the same reset. Providers work it out again each time, so it
 * wobbles by seconds (Claude: 6:59:58 then 7:00:00); a real one moves by the window's length.
 */
export function sameReset(previous: string | undefined, next: string | undefined): boolean {
  if (previous === next) return true;
  if (previous === undefined || next === undefined) return false;
  const moved = Math.abs(Date.parse(previous) - Date.parse(next));
  return Number.isFinite(moved) && moved <= 10 * 60_000;
}

const USAGE_CHECKED_AT_REFRESH_MS = 60_000;

/**
 * Fold a sparse runtime update into the limits a provider currently
 * publishes. Windows upsert by `id`; a window the update omits keeps its
 * previous values, and a window that arrives without `resetsAt` or
 * `windowDurationMins` keeps whatever the last probe resolved for it. An
 * update with no windows leaves `previous` untouched.
 *
 * An `unsupported` snapshot stays unsupported: an account that cannot have
 * subscription windows will not start reporting them mid-turn.
 */
export function applyUsageLimitsUpdate(input: {
  readonly previous: ServerProviderUsageLimits | undefined;
  readonly update: ProviderUsageLimitsUpdate;
  readonly checkedAt: string;
}): ServerProviderUsageLimits | undefined {
  const { previous, update } = input;
  if (update.windows.length === 0 || previous?.unavailable?.reason === "unsupported") {
    return previous;
  }
  const merged = new Map(previous?.windows.map((window) => [window.id, window] as const));
  // Codex sends this notification beside every token-usage tick, almost
  // always with unchanged numbers. Decide "nothing changed" per window on
  // the way through so the no-op case never allocates a new snapshot.
  let changed = false;
  for (const window of update.windows) {
    const existing = merged.get(window.id);
    // As the published ones are, or the same reset would count as a new one at every tick.
    const reading = atFullMinute(window);
    const next: ServerProviderUsageWindow = {
      ...reading,
      usedPercent: clampPercent(window.usedPercent),
      ...(window.resetsAt === undefined && existing?.resetsAt !== undefined
        ? { resetsAt: existing.resetsAt }
        : {}),
      ...(window.windowDurationMins === undefined && existing?.windowDurationMins !== undefined
        ? { windowDurationMins: existing.windowDurationMins }
        : {}),
      ...(window.limited === undefined &&
      existing?.limited !== undefined &&
      (window.resetsAt === undefined || reading.resetsAt === existing.resetsAt)
        ? { limited: existing.limited }
        : {}),
    };
    if (existing === undefined || !usageWindowEquals(existing, next)) {
      merged.set(window.id, next);
      changed = true;
    }
  }
  if (!changed && previous !== undefined && previous.unavailable === undefined) {
    // Unchanged numbers still prove the reading is current. Move its time on
    // at most once a minute, so per-tick updates stay a no-op while readers
    // that judge freshness by `checkedAt` never see a live reading go stale.
    return Date.parse(input.checkedAt) - Date.parse(previous.checkedAt) <
      USAGE_CHECKED_AT_REFRESH_MS
      ? previous
      : { ...previous, checkedAt: input.checkedAt };
  }
  return {
    ...makeUsageLimits({ checkedAt: input.checkedAt, windows: merged.values() }),
    ...(previous?.resetCredits !== undefined ? { resetCredits: previous.resetCredits } : {}),
  };
}

function usageWindowEquals(a: ServerProviderUsageWindow, b: ServerProviderUsageWindow): boolean {
  return (
    a.id === b.id &&
    a.kind === b.kind &&
    a.label === b.label &&
    a.usedPercent === b.usedPercent &&
    sameIds(a.modelIds, b.modelIds) &&
    sameIds(a.providerIds, b.providerIds) &&
    a.limited === b.limited &&
    a.resetsAt === b.resetsAt &&
    a.windowDurationMins === b.windowDurationMins
  );
}

function sameIds(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  return (
    a === b ||
    (a !== undefined &&
      b !== undefined &&
      a.length === b.length &&
      a.every((id, index) => id === b[index]))
  );
}

/**
 * Choose what to publish after a status probe finishes. The registry can show
 * an older reading with its original time when the probe reports a failure.
 *
 * A newer runtime update keeps its windows while the probe contributes the
 * windows it lacks and its other metadata.
 */
export function resolveUsageLimitsAfterProbe(input: {
  readonly published: ServerProviderUsageLimits | undefined;
  readonly probed: ServerProviderUsageLimits | undefined;
  readonly now?: number;
}): ServerProviderUsageLimits | undefined {
  const { published, probed } = input;
  // After correcting the computer's clock, the old reading can look newer for hours.
  if (
    published &&
    probed &&
    input.now !== undefined &&
    Date.parse(published.checkedAt) > input.now + USAGE_CLOCK_SKEW_MS &&
    Date.parse(probed.checkedAt) <= input.now + USAGE_CLOCK_SKEW_MS
  )
    return probed;
  if (
    published &&
    probed &&
    !published.unavailable &&
    probed.unavailable?.reason !== "unsupported" &&
    Date.parse(published.checkedAt) > Date.parse(probed.checkedAt)
  ) {
    if (probed.unavailable) return published;
    // A sparse runtime reading owns utilization; a full probe can fill its missing metadata.
    const windows = published.windows.map((window) => {
      const metadata = probed.windows.find((candidate) => candidate.id === window.id);
      return metadata === undefined || window.windowDurationMins !== undefined
        ? window
        : {
            ...metadata,
            ...window,
            kind: metadata.kind,
            label: metadata.label,
            ...(metadata.windowDurationMins === undefined
              ? {}
              : { windowDurationMins: metadata.windowDurationMins }),
          };
    });
    // A reply names only some limits; the ones it left out are no less there.
    const unnamed = probed.windows.filter(({ id }) => !windows.some((window) => window.id === id));
    return {
      ...probed,
      checkedAt: published.checkedAt,
      windows: unnamed.length === 0 ? windows : sortWindows([...windows, ...unnamed]),
    };
  }
  if (!published || !probed || published.unavailable || probed.unavailable) return probed;
  const windows = probed.windows.map((window) => {
    const existing = published.windows.find((candidate) => candidate.id === window.id);
    // A rounded probe cannot retract the last provider verdict or improve a
    // fractional reading in the same rounding bucket. A new reset starts fresh,
    // and so does a reading that has moved on from the one the verdict was about.
    if (
      existing?.limited === undefined ||
      existing.resetsAt === undefined ||
      !sameReset(existing.resetsAt, window.resetsAt) ||
      Math.abs(window.usedPercent - Math.round(existing.usedPercent)) > 1
    ) {
      return window;
    }
    return {
      ...window,
      limited: window.limited ?? existing.limited,
      usedPercent:
        !Number.isInteger(existing.usedPercent) &&
        Math.round(existing.usedPercent) === window.usedPercent
          ? existing.usedPercent
          : window.usedPercent,
    };
  });
  return windows.every((window, index) => window === probed.windows[index])
    ? probed
    : { ...probed, windows };
}
