import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import type { UsageProviderKind } from "@t3tools/contracts";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";

import type { DailyTotals, HourlyTotals } from "@t3tools/shared/usageMerge";
import {
  formatDayShort,
  formatHourShort,
  formatRelativeHourShort,
  formatTokens,
  formatUsd,
} from "@t3tools/shared/usageFormat";
import { cn } from "~/lib/utils";
import { UsageDitherBars } from "./UsageDither";
import { PROVIDER_ORDER, PROVIDER_PRESENTATION } from "./usageProviders";
import { observeResize } from "~/lib/observeResize";

const VIEW_WIDTH = 960;
const VIEW_HEIGHT = 260;
const TICK_COUNT = 4;
const PLOT_TOP = 8;
/** The top gridline's height as a share of the plot. */
const PLOT_SHARE = (VIEW_HEIGHT - PLOT_TOP) / VIEW_HEIGHT;
/** Up to this many bars each have their own label; more name the first, middle and last. */
const LABEL_EACH = 8;
const NONE_LOADING: ReadonlySet<UsageProviderKind> = new Set();

export type UsageChartMetric = "tokens" | "cost";
/** "provider" stacks the providers, so a day stands as high as all of them. "total" is one color. */
export type UsageChartSeries = "provider" | "total";

interface UsageProviderChartProps {
  readonly providers: readonly UsageProviderKind[];
  /** Providers whose figures are still coming in: their lines are muted. */
  readonly loadingProviders?: ReadonlySet<UsageProviderKind>;
  readonly days: readonly string[];
  readonly daily: readonly DailyTotals[];
  readonly hours: readonly string[];
  readonly hourly: readonly HourlyTotals[];
  readonly metric: UsageChartMetric;
  readonly series?: UsageChartSeries;
  readonly referenceTime: string | undefined;
  readonly resolution: "day" | "hour";
  readonly timeZone: string;
}

/** One day's per-provider values, shared by the bars and the hover readout. */
export interface DayColumn {
  readonly bands: readonly {
    readonly provider: UsageProviderKind;
    readonly value: number;
  }[];
  readonly total: number;
}

function valueFor(
  totals: DailyTotals | HourlyTotals | undefined,
  provider: UsageProviderKind,
  metric: UsageChartMetric,
): number {
  const entry = totals?.byProvider.get(provider);
  if (entry === undefined) return 0;
  return metric === "tokens" ? entry.totalTokens : entry.costUsd;
}

export function buildPeriodColumns(
  periods: readonly string[],
  byPeriod: ReadonlyMap<string, DailyTotals | HourlyTotals>,
  metric: UsageChartMetric,
): readonly DayColumn[] {
  return periods.map((period) => {
    const entry = byPeriod.get(period);
    const bands = PROVIDER_ORDER.map((provider) => ({
      provider,
      value: valueFor(entry, provider, metric),
    }));
    return { bands, total: bands.reduce((sum, band) => sum + band.value, 0) };
  });
}

/**
 * Sum of the providers on screen for one period. A provider with no entry
 * that period counts as zero, so a gap does not drop the day.
 */
export function shownPeriodTotal(
  column: DayColumn,
  providers: readonly UsageProviderKind[],
): number {
  const shown = new Set(providers);
  return column.bands.reduce((sum, band) => (shown.has(band.provider) ? sum + band.value : sum), 0);
}

/**
 * Builds a scale whose maximum is a readable 1/2/5 x 10^n step at or above the
 * peak.
 *
 * Rounding the maximum *up* is the point: stopping at the last step below the
 * peak leaves the tallest day drawn past the top of the plot, where it is
 * clipped.
 */
export function niceScale(peak: number, count: number): { max: number; ticks: readonly number[] } {
  if (peak <= 0) return { max: 0, ticks: [0] };

  const rawStep = peak / count;
  const magnitude = 10 ** Math.floor(Math.log10(rawStep));
  const normalized = rawStep / magnitude;
  const step = (normalized > 5 ? 10 : normalized > 2 ? 5 : normalized > 1 ? 2 : 1) * magnitude;

  const max = Math.ceil(peak / step) * step;
  const ticks: number[] = [];
  for (let value = 0; value <= max + step * 1e-6; value += step) ticks.push(value);
  return { max, ticks };
}

/**
 * Axis labels for a scale's ticks. Zero reads "0"; when every other label ends
 * in ".00" (whole-dollar steps) the cents are dropped, so the axis reads "$1,
 * $2, $3" instead of repeating zeros the steps never use.
 */
export function axisTickLabels(
  ticks: readonly number[],
  format: (value: number) => string,
): readonly string[] {
  const labels = ticks.map((tick) => (tick === 0 ? "0" : format(tick)));
  const wholeSteps = labels.every((label, index) => ticks[index] === 0 || label.endsWith(".00"));
  return wholeSteps
    ? labels.map((label, index) => (ticks[index] === 0 ? label : label.slice(0, -3)))
    : labels;
}

const PLACEHOLDER_TICKS = Array.from({ length: TICK_COUNT + 1 }, (_, index) => index);

/**
 * Scales to the highest sum of the providers on screen. With nothing to show yet
 * while providers load, unlabeled placeholder gridlines hold their usual spacing
 * so nothing shifts on arrival.
 */
export function chartScale(
  columns: readonly DayColumn[],
  loadingProviders: ReadonlySet<UsageProviderKind>,
  providers?: readonly UsageProviderKind[],
) {
  const peak = columns.reduce(
    (max, column) =>
      Math.max(max, providers === undefined ? column.total : shownPeriodTotal(column, providers)),
    0,
  );
  return peak === 0 && loadingProviders.size > 0
    ? { max: TICK_COUNT, ticks: PLACEHOLDER_TICKS, labeled: false }
    : { ...niceScale(peak, TICK_COUNT), labeled: true };
}

// Leaves room above the top gridline for half of its label.
function valueToY(value: number, max: number) {
  return max === 0 ? VIEW_HEIGHT : VIEW_HEIGHT - (value / max) * (VIEW_HEIGHT - PLOT_TOP);
}

interface ChartSeries {
  readonly key: string;
  readonly loading: boolean;
  readonly color: string;
  readonly values: readonly number[];
}

/**
 * The blocks of each period's bar, from the baseline up. The provider with the most stands at
 * the bottom, where its blocks are easiest to compare.
 */
export function buildChart(
  periods: readonly string[],
  byPeriod: ReadonlyMap<string, DailyTotals | HourlyTotals>,
  metric: UsageChartMetric,
  providers: readonly UsageProviderKind[],
  loadingProviders: ReadonlySet<UsageProviderKind>,
  series: UsageChartSeries = "provider",
): {
  readonly columns: readonly DayColumn[];
  readonly scale: ReturnType<typeof chartScale>;
  readonly blocks: readonly ChartSeries[];
} {
  const columns = buildPeriodColumns(periods, byPeriod, metric);
  const scale = chartScale(columns, loadingProviders, providers);
  if (series === "total") {
    const total: ChartSeries = {
      key: "total",
      loading: providers.some((provider) => loadingProviders.has(provider)),
      color: "var(--foreground)",
      values: columns.map((column) => shownPeriodTotal(column, providers)),
    };
    return { columns, scale, blocks: [total] };
  }
  const blocks = providers.map((provider): ChartSeries => {
    const slot = PROVIDER_ORDER.indexOf(provider);
    return {
      key: provider,
      loading: loadingProviders.has(provider),
      color: PROVIDER_PRESENTATION[provider].color,
      values: columns.map((column) => column.bands[slot]?.value ?? 0),
    };
  });
  const sum = (entry: ChartSeries) => entry.values.reduce((total, value) => total + value, 0);
  return { columns, scale, blocks: blocks.toSorted((a, b) => sum(b) - sum(a)) };
}

export function UsageProviderChart({
  providers,
  loadingProviders = NONE_LOADING,
  days,
  daily,
  hours,
  hourly,
  metric,
  series = "provider",
  referenceTime,
  resolution,
  timeZone,
}: UsageProviderChartProps) {
  const periods = resolution === "hour" ? hours : days;
  const byPeriod = useMemo(
    () =>
      resolution === "hour"
        ? new Map(hourly.map((entry) => [entry.hourStart, entry]))
        : new Map(daily.map((entry) => [entry.day, entry])),
    [daily, hourly, resolution],
  );
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  const plotRef = useRef<HTMLDivElement | null>(null);
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const hoverPositionRef = useRef<{ x: number; y: number } | null>(null);

  const { columns, scale, blocks } = useMemo(
    () => buildChart(periods, byPeriod, metric, providers, loadingProviders, series),
    [byPeriod, loadingProviders, metric, periods, providers, series],
  );
  const toY = (value: number) => valueToY(value, scale.max);
  const wipeKey = `${metric}:${series}:${resolution}:${periods.length}`;
  const bars = useMemo(
    () =>
      scale.max === 0
        ? []
        : blocks.map((block) => ({
            shares: block.values.map((value) => (value / scale.max) * PLOT_SHARE),
            color: block.color,
            faded: block.loading,
          })),
    [blocks, scale.max],
  );
  const format = metric === "tokens" ? formatTokens : formatUsd;

  const positionTooltip = useCallback(() => {
    const plot = plotRef.current;
    const tooltip = tooltipRef.current;
    const hoverPosition = hoverPositionRef.current;
    if (plot === null || tooltip === null || hoverPosition === null) return;

    const gap = 12;
    const tooltipWidth = tooltip.offsetWidth;
    const tooltipHeight = tooltip.offsetHeight;
    const plotWidth = plot.clientWidth;
    const plotHeight = plot.clientHeight;
    const preferredLeft =
      hoverPosition.x + gap + tooltipWidth <= plotWidth
        ? hoverPosition.x + gap
        : hoverPosition.x - gap - tooltipWidth;
    const preferredTop =
      hoverPosition.y + gap + tooltipHeight <= plotHeight
        ? hoverPosition.y + gap
        : hoverPosition.y - gap - tooltipHeight;
    const left = Math.min(Math.max(0, preferredLeft), Math.max(0, plotWidth - tooltipWidth));
    const top = Math.min(Math.max(0, preferredTop), Math.max(0, plotHeight - tooltipHeight));
    plot.style.setProperty("--usage-tooltip-left", `${left}px`);
    plot.style.setProperty("--usage-tooltip-top", `${top}px`);
  }, []);

  useLayoutEffect(() => {
    if (hoverIndex === null) return;
    positionTooltip();

    const plot = plotRef.current;
    const tooltip = tooltipRef.current;
    if (plot === null || tooltip === null) return;

    return observeResize([plot, tooltip], positionTooltip);
  }, [hoverIndex, positionTooltip]);

  const handleMove = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      const plot = plotRef.current;
      if (plot === null || periods.length === 0) return;
      const bounds = plot.getBoundingClientRect();
      if (bounds.width === 0) return;
      const localX = Math.min(bounds.width, Math.max(0, event.clientX - bounds.left));
      const localY = Math.min(bounds.height, Math.max(0, event.clientY - bounds.top));
      const fraction = localX / bounds.width;
      const index = Math.floor(fraction * periods.length);
      hoverPositionRef.current = { x: localX, y: localY };
      positionTooltip();
      setHoverIndex(Math.min(periods.length - 1, index));
    },
    [periods.length, positionTooltip],
  );

  const hoveredPeriod = hoverIndex === null ? undefined : periods[hoverIndex];
  const hoveredColumn = hoverIndex === null ? undefined : columns[hoverIndex];
  const partial = providers.some((provider) => loadingProviders.has(provider));
  const formatPeriod = (period: string) =>
    resolution === "hour" ? formatHourShort(period, timeZone) : formatDayShort(period);
  const formatTooltipPeriod = (period: string) =>
    resolution === "hour" && referenceTime !== undefined
      ? formatRelativeHourShort(period, referenceTime, timeZone)
      : formatPeriod(period);

  return (
    <div className="flex max-h-84 flex-auto flex-col gap-1">
      <div className="flex min-h-56 flex-1 gap-2">
        {/* Axis labels sit outside the plot so they stay aligned to gridlines. */}
        <div className="relative w-14 shrink-0">
          {scale.labeled
            ? axisTickLabels(scale.ticks, format).map((label, index) => (
                <span
                  key={scale.ticks[index]}
                  className="absolute right-0 -translate-y-1/2 text-3xs text-muted-foreground tabular-nums"
                  style={{ top: `${(toY(scale.ticks[index]!) / VIEW_HEIGHT) * 100}%` }}
                >
                  {label}
                </span>
              ))
            : null}
        </div>

        <div
          ref={plotRef}
          className="relative flex-1"
          onMouseMove={handleMove}
          onMouseLeave={() => {
            hoverPositionRef.current = null;
            setHoverIndex(null);
          }}
        >
          {scale.labeled && scale.max === 0 ? (
            <p className="pointer-events-none absolute inset-0 flex items-center justify-center text-xs text-muted-foreground">
              {/* Tokens without rates still count as usage; only their cost is missing. */}
              {metric === "cost" &&
              (resolution === "hour" ? hourly : daily).some((entry) => entry.totalTokens > 0)
                ? "No priced usage in this range"
                : "No usage in this range"}
            </p>
          ) : null}
          <UsageDitherBars series={bars} revealKey={wipeKey} />
          <svg
            className="absolute inset-0 h-full w-full"
            viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
            preserveAspectRatio="none"
            role="img"
            aria-label={`${resolution === "hour" ? "Hourly" : "Daily"} ${series === "total" ? "total " : ""}${metric === "tokens" ? "processed tokens" : "cost"}${series === "total" ? "" : " by provider"}`}
          >
            {scale.ticks.map((tick) => {
              const y = toY(tick);
              return (
                <line
                  key={tick}
                  x1={0}
                  x2={VIEW_WIDTH}
                  y1={y}
                  y2={y}
                  stroke="currentColor"
                  strokeWidth={1}
                  className="text-border"
                  vectorEffect="non-scaling-stroke"
                />
              );
            })}

            {hoverIndex === null || hoveredPeriod === undefined ? null : (
              <rect
                x={(hoverIndex / periods.length) * VIEW_WIDTH}
                width={VIEW_WIDTH / periods.length}
                y={PLOT_TOP}
                height={VIEW_HEIGHT - PLOT_TOP}
                fill="currentColor"
                className="text-foreground/8"
              />
            )}
          </svg>

          {hoveredPeriod === undefined ? null : (
            <div
              ref={tooltipRef}
              className="surface-glass pointer-events-none absolute z-10 min-w-36 max-w-full rounded-xl border border-border/50 px-2.5 py-2 text-xs shadow-lg"
              style={{
                left: "var(--usage-tooltip-left, 0px)",
                top: "var(--usage-tooltip-top, 0px)",
              }}
            >
              <div className="mb-1 text-muted-foreground">{formatTooltipPeriod(hoveredPeriod)}</div>
              {series === "total" ? (
                <div className="flex items-center justify-between gap-3">
                  <span className="text-muted-foreground">Total</span>
                  <span
                    className={cn(
                      "tabular-nums",
                      partial ? "text-muted-foreground" : "text-foreground",
                    )}
                  >
                    {format(
                      hoveredColumn === undefined ? 0 : shownPeriodTotal(hoveredColumn, providers),
                    )}
                  </span>
                </div>
              ) : (
                <>
                  {providers.map((provider) => {
                    const { label, driverKind, acpRegistryAgentId } =
                      PROVIDER_PRESENTATION[provider];
                    return (
                      <div key={provider} className="flex items-center justify-between gap-3">
                        <span className="flex items-center gap-1.5 text-muted-foreground">
                          <ProviderInstanceIcon
                            driverKind={driverKind}
                            acpRegistryAgentId={acpRegistryAgentId}
                            displayName={label}
                            iconClassName="size-3"
                          />
                          {label}
                        </span>
                        <span
                          className={cn(
                            "tabular-nums",
                            loadingProviders.has(provider)
                              ? "text-muted-foreground"
                              : "text-foreground",
                          )}
                        >
                          {format(
                            hoveredColumn?.bands.find((band) => band.provider === provider)
                              ?.value ?? 0,
                          )}
                        </span>
                      </div>
                    );
                  })}
                  <div className="mt-1 flex items-center justify-between gap-3 border-t border-border pt-1">
                    <span className="text-muted-foreground">Total</span>
                    <span
                      className={cn(
                        "tabular-nums",
                        partial ? "text-muted-foreground" : "text-foreground",
                      )}
                    >
                      {format(hoveredColumn?.total ?? 0)}
                    </span>
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      </div>

      <div className="flex pl-16 text-3xs text-muted-foreground uppercase">
        {periods.length <= LABEL_EACH ? (
          periods.map((period) => (
            <span key={period} className="min-w-0 flex-1 truncate text-center">
              {formatPeriod(period)}
            </span>
          ))
        ) : (
          <div className="flex min-w-0 flex-1 justify-between">
            {[0, Math.floor(periods.length / 2), periods.length - 1].map((index) => (
              <span key={index}>{formatPeriod(periods[index]!)}</span>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
