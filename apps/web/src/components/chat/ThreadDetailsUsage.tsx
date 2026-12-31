import type {
  EnvironmentId,
  ThreadId,
  ProviderInstanceId,
  ServerProvider,
  ServerProviderUsageWindow,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts";
import { rememberedAccountFailure } from "@t3tools/contracts";
import {
  collectProviderUsageLimits,
  displayProviderUsageWindows,
  formatAsOf,
  formatDuration,
  type LimitPace,
  limitsNotice,
  olderReadingAt,
  paceOf,
  remainingPercent,
  remainingPercentLabel,
} from "@t3tools/shared/usageLimits";
import {
  describeLimitForecast,
  LIMIT_WARNING_MIN_USED_PERCENT,
  usageWindowForecast,
} from "@t3tools/shared/usageLimitForecast";
import { useAtomValue } from "@effect/atom-react";
import { providerHealthNotice } from "@t3tools/client-runtime/providerHealth";
import { useAtomCommand } from "../../state/use-atom-command";
import { InlineButton } from "../ui/button";
import { ChevronDownIcon } from "lucide-react";
import type { ReactNode } from "react";
import type { SessionConfiguration } from "@t3tools/client-runtime/state/harness-comparison";

import { usePrivacyMode } from "../../hooks/usePrivacyMode";
import { usePrimarySettings } from "../../hooks/useSettings";
import { useNowMinute } from "../../hooks/useNowMinute";
import { type ContextWindowSnapshot, formatContextWindowTokens } from "../../lib/contextWindow";
import { cn } from "../../lib/utils";
import { formatClockTime, formatUpcomingTimestamp } from "../../timestampFormat";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { formatContextWindowCompactionMessage } from "./ContextWindowMeter.logic";
import { ThreadDetailsFoldBody, ThreadDetailsSection } from "./ThreadDetailsSection";
import { useThreadDetailsFold } from "./threadDetailsFolds";

import { AuthDiagnosticsReadScope } from "@t3tools/contracts";
import { formatUsageRunOut, threadUsageRows } from "@t3tools/shared/usageFormat";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";

const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

const PACE_LABEL: Record<LimitPace, string> = {
  ahead: "Ahead of pace",
  on: "On pace",
  under: "Under pace",
};

const HARNESS_CHANGED_NOTE =
  "The session reports a different compaction limit. A new session uses the saved setting.";

export interface ThreadDetailsUsageInput {
  readonly providerInstanceId: ProviderInstanceId | null;
  /** The chat's model: a refused key can be about one maker's models only. */
  readonly model?: string | undefined;
  readonly providers: readonly ServerProvider[];
  readonly sources: UsageLimitSourceSnapshots;
  readonly contextWindow: ContextWindowSnapshot | null;
}

type UsageTone = "error" | "warning" | null;
type UsageFold = { readonly open: boolean; readonly onToggle: () => void };

/**
 * The one limit window worth the card's single capacity line: the one that stops
 * work first. A window forecast to run out before it resets wins, the earliest
 * first; otherwise the window with the least room left.
 */
export function primaryUsageWindow(
  windows: ReadonlyArray<ServerProviderUsageWindow>,
  now: number,
): ServerProviderUsageWindow | null {
  const rank = (window: ServerProviderUsageWindow) => {
    const resetsAt = window.resetsAt === undefined ? Number.NaN : Date.parse(window.resetsAt);
    if (Number.isFinite(resetsAt) && resetsAt <= now) {
      return [2, remainingPercent(window)] as const;
    }
    const forecast = usageWindowForecast(window, now);
    return forecast?.kind === "runsOut"
      ? ([0, forecast.at] as const)
      : ([1, remainingPercent(window)] as const);
  };
  return (
    windows
      .map((window) => ({ window, rank: rank(window) }))
      .toSorted((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1])[0]?.window ?? null
  );
}

/** The chat's totals on one line; the rows behind it carry the rest. */
export function chatUsageSummary(
  rows: ReadonlyArray<{ readonly label: string; readonly value: string }>,
): string {
  const value = (label: string) => rows.find((row) => row.label === label)?.value;
  const tokens = value("Tokens");
  const cost = value("Cost");
  if (tokens !== undefined) return cost === undefined ? `${tokens} tokens` : `${tokens} · ${cost}`;
  return rows[0] ? `${rows[0].label} ${rows[0].value}` : "";
}

/**
 * An account warning the owner must act on: out of credit, or signed out in its last
 * run. It leads the card, and stays until a run works or it is cleared.
 */
export function ThreadDetailsAccountNotice({
  providerInstanceId,
  model,
  providers,
  environmentId,
}: Pick<ThreadDetailsUsageInput, "providerInstanceId" | "model" | "providers"> & {
  readonly environmentId: EnvironmentId;
}) {
  const clear = useAtomCommand(serverEnvironment.refreshProviders);
  const canClear = useAtomValue(
    serverEnvironment.refreshProviders.permissionAtom(environmentId, {
      instanceId: providerInstanceId ?? undefined,
      clearOutOfCredit: true,
    }),
  );
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const provider = providers.find((entry) => entry.instanceId === providerInstanceId);
  const health =
    provider && rememberedAccountFailure(provider, model)
      ? providerHealthNotice(provider, now, model)
      : null;
  if (!health) return null;
  return (
    <div className="border-b border-border/65 px-4.5 py-2.5 text-xs text-warning-foreground">
      <span>{health.outOfCredit ? health.message : `${health.title}: ${health.message}`}</span>
      {providerInstanceId && canClear ? (
        <div>
          <InlineButton
            onClick={() => {
              void clear({
                environmentId,
                input: { instanceId: providerInstanceId, clearOutOfCredit: true },
              });
            }}
          >
            Clear
          </InlineButton>
        </div>
      ) : null}
    </div>
  );
}

/**
 * The chat's capacity at a glance: one account limit line, the context window, and
 * one line of chat totals. The other limit windows, the harness and the per-stat rows
 * wait behind remembered folds. A warning the owner must act on is never folded.
 */
export function ThreadDetailsUsage({
  providerInstanceId,
  providers,
  sources,
  contextWindow,
  environmentId,
  threadId,
  session = null,
}: ThreadDetailsUsageInput & {
  readonly environmentId: EnvironmentId;
  /** Null for a chat that has not started: it has no totals and no session yet. */
  readonly threadId: ThreadId | null;
  readonly session?: SessionConfiguration | null | undefined;
}) {
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const privacy = usePrivacyMode();
  const [limitsOpen, toggleLimits] = useThreadDetailsFold("limits");
  const [usageOpen, toggleUsage] = useThreadDetailsFold("usage");
  const canReadUsage = useEnvironmentScope(environmentId, AuthDiagnosticsReadScope);
  // One request, mounted only while the details card is open.
  const chatUsage = useEnvironmentQuery(
    canReadUsage && threadId !== null
      ? serverEnvironment.threadUsage({ environmentId, input: { threadId, timeZone } })
      : null,
  ).data;
  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}:00Z`);
  const clock = (ms: number) => formatClockTime(ms, timestampFormat);
  const report =
    providerInstanceId !== null
      ? collectProviderUsageLimits(providerInstanceId, providers, sources, now)
      : null;
  // Only this instance's data: the report keeps one instance per login, and any other entry may be
  // a different login or workspace, so fall back to the instance's own snapshot.
  const limits =
    report?.accounts.find((entry) => entry.instanceId === providerInstanceId)?.limits ??
    providers.find((provider) => provider.instanceId === providerInstanceId)?.usageLimits;
  const provider = providers.find((entry) => entry.instanceId === providerInstanceId);
  const windows =
    limits && provider
      ? displayProviderUsageWindows(provider.driver, limits.windows)
      : (limits?.windows ?? []);
  const notice = limits && windows.length === 0 ? limitsNotice(limits) : null;
  const readAt = limits ? olderReadingAt(limits) : null;
  const reading = readAt === null ? null : `Reading ${formatAsOf(readAt, now)}`;
  const harness = session !== null && !privacy ? session : null;
  // The account names the capacity line; a changed harness is a warning and gets its own row.
  const account = harness && !harness.changed ? harness.title : null;
  const describe = (window: ServerProviderUsageWindow) =>
    describeLimitWindow(window, now, timestampFormat);
  const primary = primaryUsageWindow(windows, now);
  const primaryLimit = primary ? describe(primary) : null;
  // A forecast with most of the limit left is information; it stays visible once the toast would warn.
  const primaryRunsOut = primaryLimit?.runsOut?.tone === "warning" ? primaryLimit.runsOut : null;
  const foldedLimits = windows.flatMap((window) => {
    const limit = window === primary && primaryLimit ? primaryLimit : describe(window);
    return [
      // The capacity line already is this window unless the account names the line.
      ...(window === primary && account === null ? [] : [{ kind: "window" as const, limit }]),
      ...(limit.runsOut && !(window === primary && primaryRunsOut)
        ? [{ kind: "runsOut" as const, limit, runsOut: limit.runsOut }]
        : []),
    ];
  });
  const hasCapacity = primaryLimit !== null || notice !== null || harness !== null;
  const limitsFold: UsageFold | undefined =
    foldedLimits.length > 0 || harness !== null || (reading !== null && hasCapacity)
      ? { open: limitsOpen, onToggle: toggleLimits }
      : undefined;
  const usageRows =
    chatUsage && threadId !== null ? threadUsageRows(chatUsage, threadId, clock) : [];
  const usageFold: UsageFold | undefined =
    usageRows.length > 1 ? { open: usageOpen, onToggle: toggleUsage } : undefined;
  if (!hasCapacity && !contextWindow && usageRows.length === 0) return null;
  // Rows share one grid so labels, bars and values line up down the group.
  const chevrons = limitsFold !== undefined || usageFold !== undefined;

  return (
    <ThreadDetailsSection
      headingId="thread-details-usage-heading"
      title="Usage and limits"
      showHeading={false}
    >
      <div
        className={cn(
          "grid gap-x-2.5 text-xs",
          chevrons
            ? "grid-cols-[auto_minmax(2.5rem,1fr)_auto_0.75rem]"
            : "grid-cols-[auto_minmax(2.5rem,1fr)_auto]",
        )}
      >
        {primaryLimit ? (
          <UsageRow
            label={account ?? primaryLimit.label}
            fill={primaryLimit.left}
            tone={primaryLimit.tone}
            value={primaryLimit.room}
            ariaValue={
              account === null ? primaryLimit.room : `${primaryLimit.label} ${primaryLimit.room}`
            }
            fold={limitsFold}
            tooltip={
              <>
                {primaryLimit.tooltip}
                {reading ? <span className="text-muted-foreground">{reading}</span> : null}
              </>
            }
          />
        ) : notice ? (
          <UsageRow
            label={account ?? "Limits"}
            fill={null}
            tone={null}
            value={account === null ? "Unavailable" : "Limits unavailable"}
            fold={limitsFold}
            tooltip={<span className="text-foreground">{notice}</span>}
          />
        ) : harness ? (
          <UsageRow
            label="Harness"
            fill={null}
            tone={harness.changed ? "warning" : null}
            value={harness.title}
            fold={limitsFold}
            tooltip={
              <span className="text-foreground">
                {harness.changed ? HARNESS_CHANGED_NOTE : "The harness this chat runs on"}
              </span>
            }
          />
        ) : null}
        {primaryRunsOut ? (
          <UsageRow
            label="Runs out"
            fill={null}
            tone="warning"
            value={primaryRunsOut.value}
            tooltip={<span>{primaryLimit?.forecast}</span>}
          />
        ) : null}
        {harness?.changed && (primaryLimit || notice) ? (
          <UsageRow
            label="Harness"
            fill={null}
            tone="warning"
            value={harness.title}
            tooltip={<span className="text-foreground">{HARNESS_CHANGED_NOTE}</span>}
          />
        ) : null}
        {limitsFold?.open ? (
          <ThreadDetailsFoldBody subgrid>
            {foldedLimits.map((row) =>
              row.kind === "window" ? (
                <UsageRow
                  key={row.limit.id}
                  label={row.limit.label}
                  fill={row.limit.left}
                  tone={row.limit.tone}
                  // "left" is spelled out: toasts and the Usage page count the same window as used.
                  value={row.limit.room}
                  tooltip={row.limit.tooltip}
                />
              ) : (
                <UsageRow
                  key={`${row.limit.id}:runs-out`}
                  label="Runs out"
                  fill={null}
                  tone={row.runsOut.tone}
                  value={row.runsOut.value}
                  tooltip={<span>{row.limit.forecast}</span>}
                />
              ),
            )}
            {reading ? (
              <p className="col-span-full px-2.5 py-0.5 text-muted-foreground">{reading}</p>
            ) : null}
            {harness ? (
              <dl className="col-span-full m-0 space-y-1 px-2.5 py-1">
                {harness.rows.map((row) => (
                  <div key={row.label} className="flex flex-wrap justify-between gap-x-2 gap-y-0.5">
                    <dt className="text-muted-foreground">{row.label}</dt>
                    <dd className="m-0 min-w-0 wrap-anywhere tabular-nums text-foreground/80">
                      {row.text}
                    </dd>
                  </div>
                ))}
              </dl>
            ) : null}
            {harness?.changed ? (
              <p className="col-span-full px-2.5 py-0.5 text-muted-foreground">
                {HARNESS_CHANGED_NOTE}
              </p>
            ) : null}
          </ThreadDetailsFoldBody>
        ) : null}
        {contextWindow ? <ContextRow usage={contextWindow} /> : null}
        {usageFold ? (
          <UsageRow
            label="Usage"
            fill={null}
            tone={null}
            value={chatUsageSummary(usageRows)}
            fold={usageFold}
            tooltip={usageRows.map((row, index) => (
              <span
                key={row.label}
                className={index === 0 ? "text-foreground" : "text-muted-foreground"}
              >
                {row.label} {row.value}
              </span>
            ))}
          />
        ) : null}
        {usageRows.length > 0 && usageFold?.open !== false ? (
          <ChatUsageRows rows={usageRows} folded={usageFold !== undefined} />
        ) : null}
      </div>
    </ThreadDetailsSection>
  );
}

/** A lone stat needs no fold; several sit behind the Usage line. */
function ChatUsageRows({
  rows,
  folded,
}: {
  readonly rows: ReturnType<typeof threadUsageRows>;
  readonly folded: boolean;
}) {
  const list = rows.map((row) => (
    <UsageRow
      key={row.label}
      label={row.label}
      fill={row.fill}
      tone={null}
      value={row.value}
      tooltip={row.details.map((line, index) => (
        <span key={line} className={index === 0 ? "text-foreground" : "text-muted-foreground"}>
          {line}
        </span>
      ))}
    />
  ));
  return folded ? <ThreadDetailsFoldBody subgrid>{list}</ThreadDetailsFoldBody> : list;
}

/** The thread's context window. The bar fills as context is used; the tick marks auto-compaction. */
function ContextRow({ usage }: { readonly usage: ContextWindowSnapshot }) {
  const maxTokens = usage.maxTokens != null && usage.maxTokens > 0 ? usage.maxTokens : null;
  const used =
    maxTokens !== null && usage.usedPercentage !== null
      ? Math.round(Math.max(0, Math.min(100, usage.usedPercentage)))
      : null;
  const threshold = usage.autoCompactThreshold ?? null;
  const tick =
    maxTokens !== null && threshold !== null && threshold > 0 && threshold < maxTokens
      ? (threshold / maxTokens) * 100
      : null;
  const usedTokens = formatContextWindowTokens(usage.usedTokens);
  return (
    <UsageRow
      label="Context"
      fill={used}
      tone={used === null ? null : used >= 90 ? "error" : used >= 80 ? "warning" : null}
      tick={tick}
      muted
      value={
        maxTokens !== null ? `${usedTokens} / ${formatContextWindowTokens(maxTokens)}` : usedTokens
      }
      ariaValue={used !== null ? `${used}% used` : `${usedTokens} tokens used`}
      tooltip={
        <>
          <span className="text-foreground">
            {used !== null ? `Context: ${used}% used` : `Context: ${usedTokens} tokens used`}
          </span>
          {maxTokens !== null ? (
            <span className="text-muted-foreground">
              {usage.usedTokens.toLocaleString("en-US")} of {maxTokens.toLocaleString("en-US")}{" "}
              tokens
            </span>
          ) : null}
          {threshold !== null && threshold > 0 ? (
            <span className="text-muted-foreground">
              {formatContextWindowCompactionMessage(null, threshold)}
            </span>
          ) : null}
        </>
      }
    />
  );
}

/** One limit window as a row reads it: room left, its tone, and the run-out forecast. */
function describeLimitWindow(
  window: ServerProviderUsageWindow,
  now: number,
  timestampFormat: Parameters<typeof formatClockTime>[1],
) {
  const clock = (ms: number) => formatClockTime(ms, timestampFormat);
  const left = remainingPercent(window);
  const room = `${remainingPercentLabel(window)} left`;
  const pace = paceOf(window, now);
  const projection = usageWindowForecast(window, now);
  const forecast = projection ? describeLimitForecast(projection, now, clock).text : null;
  const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
  const tone: UsageTone = left <= 10 ? "error" : left <= 20 ? "warning" : null;
  const runsOutTone: UsageTone = 100 - left >= LIMIT_WARNING_MIN_USED_PERCENT ? "warning" : null;
  return {
    id: window.id,
    label: window.label,
    left,
    room,
    tone,
    forecast,
    runsOut:
      projection?.kind === "runsOut"
        ? { value: formatUsageRunOut(projection.at, clock), tone: runsOutTone }
        : null,
    tooltip: (
      <>
        <span className="text-foreground">
          {window.label}: {room}
        </span>
        {window.resetsAt && resetsAt > now ? (
          <span className="text-muted-foreground">
            Resets in {formatDuration(resetsAt - now)} ·{" "}
            {formatUpcomingTimestamp(window.resetsAt, timestampFormat, now)}
          </span>
        ) : null}
        {pace ? <span className="text-muted-foreground">{PACE_LABEL[pace]}</span> : null}
        {forecast ? <span className="text-muted-foreground">{forecast}</span> : null}
      </>
    ),
  };
}

/**
 * One label, hairline, and value row; the whole row opens the details tooltip.
 * A row with a fold is a button: a tap opens what it keeps behind it.
 */
function UsageRow({
  label,
  fill,
  tone,
  tick = null,
  value,
  ariaValue = value,
  tooltip,
  muted = false,
  fold,
}: {
  readonly label: string;
  /** Bar fill from 0 to 100. Null hides the bar. */
  readonly fill: number | null;
  readonly tone: UsageTone;
  /** A marker on the bar, from 0 to 100. */
  readonly tick?: number | null;
  readonly value: string;
  readonly ariaValue?: string;
  readonly tooltip: ReactNode;
  readonly muted?: boolean;
  readonly fold?: UsageFold | undefined;
}) {
  const rowClass =
    "col-span-full grid h-6 grid-cols-subgrid items-center rounded-lg px-2.5 text-start outline-none pointer-coarse:h-9 hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-black/[0.035] dark:hover:bg-white/[0.08] dark:data-popup-open:bg-white/[0.08]";
  return (
    <Tooltip>
      <TooltipTrigger
        // Without a fold the details are all a click can ask for, so they stay.
        closeOnClick={fold !== undefined}
        render={
          fold ? (
            <button
              type="button"
              aria-label={`${label}: ${ariaValue}`}
              aria-expanded={fold.open}
              onClick={fold.onToggle}
              className={cn(rowClass, "cursor-pointer")}
            />
          ) : (
            <div
              tabIndex={0}
              role="img"
              aria-label={`${label}: ${ariaValue}`}
              className={cn(rowClass, "cursor-default")}
            />
          )
        }
      >
        <span className="max-w-28 truncate text-muted-foreground">{label}</span>
        {fill !== null ? (
          <span className="relative h-[3px] rounded-full bg-muted-foreground/30 dark:bg-muted-foreground/20">
            {fill > 0 ? (
              <span
                className={cn(
                  "absolute inset-y-0 left-0 rounded-full",
                  tone === "error"
                    ? "bg-error"
                    : tone === "warning"
                      ? "bg-warning"
                      : muted
                        ? "bg-muted-foreground"
                        : "bg-foreground/80",
                )}
                style={{ width: `max(${fill}%, 6px)` }}
              />
            ) : null}
            {tick !== null ? (
              <span
                aria-hidden
                className="absolute -top-[3px] h-[9px] w-px -translate-x-1/2 bg-foreground/60"
                style={{ left: `${tick}%` }}
              />
            ) : null}
          </span>
        ) : null}
        <span
          className={cn(
            // Text-only rows span the bar column so they never widen the shared value column.
            "min-w-0 truncate text-end font-medium tabular-nums",
            fill === null && "col-span-2",
            tone === "error"
              ? "text-error-foreground"
              : tone === "warning"
                ? "text-warning-foreground"
                : fill === null
                  ? "text-muted-foreground"
                  : "text-foreground/80",
          )}
        >
          {value}
        </span>
        {fold ? (
          <ChevronDownIcon
            aria-hidden
            className={cn(
              "size-3 text-muted-foreground transition-transform duration-150 ease-out motion-reduce:transition-none",
              !fold.open && "-rotate-90",
            )}
          />
        ) : null}
      </TooltipTrigger>
      {/* Rows sit 8px inside the card; clear its edge instead of overlapping it. */}
      <TooltipPopup side="left" sideOffset={16}>
        <div className="flex flex-col gap-0.5">{tooltip}</div>
      </TooltipPopup>
    </Tooltip>
  );
}
