import { useAccountName } from "../../hooks/useAccountName";
import { useAtomValue } from "@effect/atom-react";
import {
  LIMIT_TONE_COLOR,
  limitTone,
  planRunsFromThreads,
  planUse,
  resetsInShort,
  statusRowRings,
  statusRowVisibleRings,
  summarizeProviderLimits,
  upcomingResetAt,
  type StatusRing,
} from "@t3tools/client-runtime/limits-glance";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts";
import {
  collectLimitAccounts,
  collectLimitPools,
  formatAsOf,
  isUsageWindowAlmostOut,
  isUsageWindowLimited,
  recentUseBySource,
  remainingPercent,
  remainingPercentLabel,
  usedPercentLabel,
  limitPoolIconUrl,
} from "@t3tools/shared/usageLimits";
import { useNavigate } from "@tanstack/react-router";
import { BellIcon } from "lucide-react";
import { memo, type ReactNode, useCallback, useMemo, useState } from "react";

import { useNowMinuteMs } from "../../hooks/useNowMinute";
import { usePrimarySettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { observeResize } from "../../lib/observeResize";
import { useThreadShells } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { useSharedChoices } from "../../state/sharedChoices";
import { formatClockTime, formatResetMoment } from "../../timestampFormat";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { ScrollArea } from "../ui/scroll-area";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { useSidebar } from "../ui/sidebar";
import { focusUsageLimitsPlan } from "../usage/usageLimitsFocus";
import { readUsagePagePreferences, saveUsagePagePreferences } from "../usage/usagePagePreferences";

/** The most rings the dock draws; a narrow sidebar draws fewer. */
const RING_LIMIT = 8;
const RING_SIZE = 20;
const RING_STROKE = 2.25;
const RING_RADIUS = (RING_SIZE - RING_STROKE) / 2;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

function useRingName(ring: StatusRing) {
  const accountName = useAccountName();
  const { driver } = ring.limits;
  return ring.label == null
    ? (PROVIDER_DISPLAY_NAMES[driver] ?? String(driver))
    : accountName(ring.key, ring.label, driver);
}

/** Only older readings behind it: newest read timestamp, or null when any reading is live. */
function olderReadingTimestamp({ limits: { pool } }: StatusRing): number | null {
  if (pool.accounts.length === 0) return null;
  let newest: number | null = null;
  for (const account of pool.accounts) {
    if (account.asOf === undefined || account.limits.refreshing) return null;
    newest = newest === null ? account.asOf : Math.max(newest, account.asOf);
  }
  return newest;
}

/** Only older readings behind it: drawn quieter, as on the phone. */
const isOlderReading = (ring: StatusRing) => olderReadingTimestamp(ring) !== null;

const usedShare = ({ limits: { tightest } }: StatusRing) =>
  isUsageWindowLimited(tightest)
    ? 100
    : Math.min(isUsageWindowAlmostOut(tightest) ? 99 : 100, Math.max(0, tightest.usedPercent));

function describeWindow(window: StatusRing["limits"]["tightest"], now: number): string {
  const resets = resetsInShort(window, now);
  return `${window.label} ${usedPercentLabel(window)}${resets ? ` · resets in ${resets}` : ""}`;
}

/** Every window of a plan, on hover of its ring or bar. */
function PlanTooltip({ ring, now }: { ring: StatusRing; now: number }) {
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const asOf = olderReadingTimestamp(ring);
  const name = useRingName(ring);
  return (
    <TooltipPopup side="top">
      <div className="flex flex-col gap-0.5 py-0.5">
        <span className="font-medium">{name}</span>
        {asOf !== null ? (
          <span className="opacity-70">
            {formatAsOf(asOf, now, (ms) => formatClockTime(ms, timestampFormat))}
          </span>
        ) : null}
        {ring.limits.windows.map((window) => (
          <span key={`${window.kind}:${window.id}`} className="tabular-nums opacity-80">
            {describeWindow(window, now)}
          </span>
        ))}
      </div>
    </TooltipPopup>
  );
}

interface PlanProps {
  readonly ring: StatusRing;
  readonly now: number;
  readonly onOpen: () => void;
}

function LimitRing({ ring, now, onOpen }: PlanProps) {
  const { tightest, driver, pool } = ring.limits;
  const older = isOlderReading(ring);
  const used = usedShare(ring);
  const name = useRingName(ring);
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label={`${name}: ${describeWindow(tightest, now)}. Open limits.`}
            onClick={onOpen}
            className="group/ring relative flex size-8 cursor-pointer items-center justify-center rounded-(--control-radius) outline-hidden ring-ring transition-[background-color,scale] duration-100 ease-out hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset active:scale-[0.96] motion-reduce:transition-none motion-reduce:active:scale-100"
          >
            <svg
              aria-hidden
              width={RING_SIZE}
              height={RING_SIZE}
              viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`}
              className={cn("size-5 -rotate-90", older && "opacity-45")}
            >
              <circle
                cx={RING_SIZE / 2}
                cy={RING_SIZE / 2}
                r={RING_RADIUS}
                fill="none"
                strokeWidth={RING_STROKE}
                className="stroke-sidebar-foreground/12"
              />
              {/* A round cap on a zero-length dash paints a dot even on a fresh plan. */}
              {used > 0 ? (
                <circle
                  cx={RING_SIZE / 2}
                  cy={RING_SIZE / 2}
                  r={RING_RADIUS}
                  fill="none"
                  stroke={LIMIT_TONE_COLOR[limitTone(used)]}
                  strokeWidth={RING_STROKE}
                  strokeLinecap="round"
                  strokeDasharray={`${(used / 100) * RING_CIRCUMFERENCE} ${RING_CIRCUMFERENCE}`}
                />
              ) : null}
            </svg>
            <span
              className={cn(
                "absolute inset-0 flex items-center justify-center",
                older && "opacity-45",
              )}
            >
              <ProviderInstanceIcon
                driverKind={driver}
                displayName={name}
                acpRegistryIconUrl={limitPoolIconUrl(pool)}
                className="size-2.5"
                iconClassName="size-2.5"
              />
            </span>
          </button>
        }
      />
      <PlanTooltip ring={ring} now={now} />
    </Tooltip>
  );
}

/** A plan's tightest limit on two lines: its name, what is left and when it resets, over a bar. */
function LimitBar({ ring, now, onOpen }: PlanProps) {
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const { tightest, driver, pool } = ring.limits;
  const older = isOlderReading(ring);
  const spent = isUsageWindowLimited(tightest);
  const tone = spent ? "critical" : limitTone(usedShare(ring));
  // The bar fills with what is left, as on the Limits page and in the chat's details.
  const left = remainingPercent(tightest);
  const name = useRingName(ring);
  const resetsAt = upcomingResetAt(tightest, now);
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label={`${name}: ${describeWindow(tightest, now)}. Open limits.`}
            onClick={onOpen}
            className="flex h-8 w-full shrink-0 cursor-pointer flex-col justify-center gap-1 rounded-(--control-radius) px-2 text-xs outline-hidden ring-ring transition-colors duration-100 ease-out hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset motion-reduce:transition-none"
          >
            {/* One line tall. The name's basis is its shortest form, so it gives up room first;
                then the reset time wraps out of sight and the name takes what that frees. */}
            <span
              className={cn(
                "flex h-4 w-full flex-wrap gap-x-1.5 overflow-hidden leading-4 whitespace-nowrap",
                older && "opacity-60",
              )}
            >
              <span className="flex h-4 shrink-0 items-center">
                <ProviderInstanceIcon
                  driverKind={driver}
                  displayName={name}
                  acpRegistryIconUrl={limitPoolIconUrl(pool)}
                  className="size-3"
                  iconClassName="size-3"
                />
              </span>
              <span className="min-w-0 flex-1 basis-14 truncate text-start text-sidebar-muted-foreground">
                {name}
              </span>
              <span
                className={cn(
                  "shrink-0 font-medium tabular-nums",
                  tone === "critical" ? "text-error-foreground" : "text-sidebar-foreground/80",
                )}
              >
                {remainingPercentLabel(tightest)} left
              </span>
              {resetsAt === null ? null : (
                <span className="shrink-0 text-sidebar-muted-foreground tabular-nums">
                  · {formatResetMoment(resetsAt, timestampFormat, now)}
                </span>
              )}
            </span>
            <span
              aria-hidden
              className={cn(
                "relative h-[3px] w-full overflow-hidden rounded-full bg-sidebar-foreground/12",
                older && "opacity-45",
              )}
            >
              <span
                className={cn("absolute inset-y-0 left-0 rounded-full", spent && "opacity-45")}
                style={{
                  // Nothing left leaves no fill to colour, so the whole track says so.
                  width: spent ? "100%" : `max(${left}%, 6px)`,
                  backgroundColor: LIMIT_TONE_COLOR[tone],
                }}
              />
            </span>
          </button>
        }
      />
      <PlanTooltip ring={ring} now={now} />
    </Tooltip>
  );
}

interface PlansProps {
  readonly rings: readonly StatusRing[];
  readonly now: number;
  /** Null opens the limits without a plan in view. */
  readonly onOpen: (plan: string | null) => void;
}

/** Every chosen plan above the dock's icons. Five fit; more scroll, and the sixth peeks out. */
function LimitBars({ rings, now, onOpen }: PlansProps) {
  return (
    <div
      data-sidebar="status-dock-bars"
      className="shrink-0 border-t border-sidebar-border/60 px-2 pt-1.5"
    >
      {/* The bars are the tab stops, as rows are in the chat list. */}
      <ScrollArea
        scrollFade
        scrollFadePadding={false}
        viewportTabIndex={-1}
        className="h-auto max-h-44"
      >
        {rings.map((ring) => (
          <LimitBar
            key={ring.key}
            ring={ring}
            now={now}
            onOpen={() => onOpen(ring.limits.pool.key)}
          />
        ))}
      </ScrollArea>
    </div>
  );
}

/** The plans in use most, as many rings as fit, then how many more there are. */
function LimitRings({
  rings,
  now,
  recentUse,
  onOpen,
}: PlansProps & { readonly recentUse: ReadonlyMap<string, number> }) {
  const threads = useThreadShells();
  const [room, setRoom] = useState(RING_LIMIT);
  const observeRoom = useCallback(
    // The rings get whatever the bell and the trailing controls leave.
    (element: HTMLDivElement) =>
      observeResize(element, ([entry]) => {
        if (!entry) return;
        // The row is one square button tall. Both dimensions change with text size.
        const { width, height } = entry.contentRect;
        if (height > 0) setRoom(Math.max(1, Math.min(RING_LIMIT, Math.floor(width / height))));
      }),
    [],
  );
  const visible = useMemo(
    () =>
      statusRowVisibleRings(
        rings,
        planUse(planRunsFromThreads(threads), now, recentUse),
        // The count of the rest takes a ring's place.
        rings.length > room ? Math.max(1, room - 1) : room,
      ),
    [now, recentUse, rings, room, threads],
  );
  return (
    <div
      ref={observeRoom}
      className={cn(
        "flex h-8 flex-1 items-center overflow-hidden",
        // Leave room for a plan and the count before wrapping the utility menu.
        rings.length > 1 ? "min-w-16" : rings.length === 1 ? "min-w-8" : "min-w-0",
      )}
    >
      {visible.shown.map((ring) => (
        <LimitRing
          key={ring.key}
          ring={ring}
          now={now}
          // A provider's plans drawn as one ring open on the first of them.
          onOpen={() => onOpen(ring.limits.pool.key)}
        />
      ))}
      {visible.more > 0 ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                aria-label={`${visible.more} more ${visible.more === 1 ? "plan" : "plans"}. Open limits.`}
                onClick={() => onOpen(null)}
                className="flex h-8 min-w-8 shrink-0 cursor-pointer items-center justify-center rounded-(--control-radius) text-xs font-medium text-sidebar-muted-foreground tabular-nums outline-hidden ring-ring transition-colors duration-100 hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset motion-reduce:transition-none"
              >
                +{visible.more}
              </button>
            }
          />
          <TooltipPopup side="top">
            {visible.more} more {visible.more === 1 ? "plan" : "plans"} on Usage
          </TooltipPopup>
        </Tooltip>
      ) : null}
    </div>
  );
}

/** `elsewhere` are the chats a chosen tab or computer leaves out of the list. */
function needsYouText(here: number, elsewhere: number): string {
  const chats = here === 1 ? "1 chat needs" : `${here} chats need`;
  if (elsewhere === 0) return here === 0 ? "Nothing needs you" : `${chats} you`;
  return here === 0
    ? `Nothing here needs you, but ${elsewhere === 1 ? "1 other chat does" : `${elsewhere} other chats do`}`
    : `${chats} you here, and ${elsewhere} elsewhere`;
}

/**
 * The sidebar's bottom bar: a ring per subscription plan at the left, as on the phone's
 * status row, then the count of chats waiting for the user and the `trailing` controls.
 * With bars chosen in Settings, the plans sit above that row instead.
 */
export const SidebarStatusDock = memo(function SidebarStatusDock(props: {
  readonly needsYouCount: number;
  readonly needsYouElsewhere: number;
  readonly needsYouActive: boolean;
  readonly onToggleNeedsYou: () => void;
  readonly trailing?: ReactNode;
}) {
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebar();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const now = useNowMinuteMs();
  const recentUse = useMemo(() => recentUseBySource(presentations), [presentations]);
  const { usageRings, usageShownAs } = useSharedChoices();
  const asBars = usageShownAs?.value === "bars";
  // Plans hidden in Settings or by their account stay out; a plan that reports no limits has no ring.
  const rings = useMemo(
    () =>
      statusRowRings(
        summarizeProviderLimits(
          collectLimitPools(collectLimitAccounts(presentations, { now }), now, recentUse),
          now,
        ),
        usageRings?.shown,
        usageRings?.combined,
      ),
    [now, presentations, recentUse, usageRings],
  );
  const openUsage = useCallback(
    (plan: string | null) => {
      if (isMobile) setOpenMobile(false);
      saveUsagePagePreferences({ ...readUsagePagePreferences(), metric: "limits" });
      focusUsageLimitsPlan(plan);
      void navigate({ to: "/usage" });
    },
    [isMobile, navigate, setOpenMobile],
  );
  const { needsYouCount } = props;
  const needsYouLabel = needsYouText(needsYouCount, props.needsYouElsewhere);

  const showBars = asBars && rings.length > 0;
  const icons = (
    <div
      data-sidebar="status-dock"
      className={cn(
        "flex min-h-11 shrink-0 flex-wrap items-center justify-end gap-0.5 px-2 py-1 [--spacing:min(0.25rem,5px)]",
        !showBars && "border-t border-sidebar-border/60",
      )}
    >
      {asBars ? (
        <div className="flex-1" />
      ) : (
        <LimitRings rings={rings} now={now} recentUse={recentUse} onOpen={openUsage} />
      )}
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              aria-label={needsYouLabel}
              aria-pressed={props.needsYouActive}
              onClick={props.onToggleNeedsYou}
              className={cn(
                "flex h-8 min-w-8 shrink-0 cursor-pointer items-center justify-center gap-1 rounded-(--control-radius) px-2 text-xs font-medium tabular-nums outline-hidden ring-ring transition-[background-color,color,scale] duration-100 ease-out hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset active:scale-[0.96] motion-reduce:transition-none motion-reduce:active:scale-100",
                needsYouCount > 0
                  ? "text-attention-foreground"
                  : "text-sidebar-muted-foreground hover:text-sidebar-foreground",
                props.needsYouActive && "bg-sidebar-row-selected",
              )}
            >
              <BellIcon aria-hidden className="size-4 shrink-0" />
              {needsYouCount > 0 ? <span>{needsYouCount}</span> : null}
            </button>
          }
        />
        <TooltipPopup side="top">
          {props.needsYouActive ? "Show all chats" : needsYouLabel}
        </TooltipPopup>
      </Tooltip>
      {props.trailing}
    </div>
  );
  return showBars ? (
    <>
      <LimitBars rings={rings} now={now} onOpen={openUsage} />
      {icons}
    </>
  ) : (
    icons
  );
});
