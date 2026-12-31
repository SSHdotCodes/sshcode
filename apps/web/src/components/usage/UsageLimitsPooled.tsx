import { useAtomValue } from "@effect/atom-react";
import { harnessMascotAgentId } from "@t3tools/shared/harnessMascots";
import { useAccountName } from "../../hooks/useAccountName";
import { usePrivacyMode, usePrivacyLabel, usePrivateComputers } from "../../hooks/usePrivacyMode";
import { Link } from "@tanstack/react-router";
import { planActivityKey, planVerdict } from "@t3tools/client-runtime/state/usage-contributors";
import { AnnouncedReset } from "./AnnouncedReset";
import { PlanActivity } from "./PlanActivity";
import {
  CHATGPT_USAGE_URL,
  collectLimitAccounts,
  collectExternalUsageLinks,
  collectLimitNotices,
  collectLimitPools,
  limitPoolsByUse,
  recentUseBySource,
  cursorUsageWindowDetails,
  displayLimitWindows,
  formatAsOf,
  formatReadTime,
  formatResetsIn,
  formatUsageBalance,
  type LimitAccount,
  type LimitPool,
  type LimitPoolMember,
  type LimitPoolWindow,
  limitPoolIconUrl,
  limitsClock,
  mistralPayAsYouGoNotices,
  monthlyBudgetDetail,
  isUsageWindowLimited,
  remainingPercent,
  currentResetCredits,
  remainingPercentLabel,
} from "@t3tools/shared/usageLimits";
import { newSessionAccountKeys } from "@t3tools/shared/accountBalance";
import { collectStorage, describeStorage } from "@t3tools/shared/storageUsage";
import {
  bankedResetTip,
  borrowedPoolForecast,
  describeBankedResetTip,
  describeLimitForecast,
  type BankedResetTip,
} from "@t3tools/shared/usageLimitForecast";
import type { EnvironmentId, StorageUsageSnapshot, UsageProviderKind } from "@t3tools/contracts";
import {
  AlertTriangleIcon,
  ArrowDownIcon,
  ChevronRightIcon,
  CloudIcon,
  ExternalLinkIcon,
  TicketIcon,
  TimerResetIcon,
} from "lucide-react";
import { Fragment, type ReactNode, useEffect, useId, useState } from "react";

import { displayLabelsAtom } from "../../state/environmentLabels";
import { environmentPresentations } from "../../state/presentation";
import { isUsageProgramHidden } from "./usageProviders";
import { ensureLocalApi } from "../../localApi";
import { clearUsageLimitsFocus, usageLimitsPlanId, useUsageLimitsFocus } from "./usageLimitsFocus";
import { usePrimarySettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { formatClockTime, formatUpcomingTimestamp } from "../../timestampFormat";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { providerClients } from "../settings/providerDriverMeta";
import { ListState } from "../ui/list-state";
import { RedactedSensitiveText } from "../settings/RedactedSensitiveText";
import { Button } from "../ui/button";
import { OpenAI } from "../Icons";
import { Alert, AlertTitle } from "../ui/alert";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import {
  PaceIcon,
  ResetCreditDialog,
  barColor,
  resetCreditsSummary,
  useResetCredit,
} from "./UsageLimits";

/** `someone@example.com` → `SE`: enough to tell accounts apart, too little to identify one. */
function accountInitials(email: string): string {
  const [local = "", domain = ""] = email.split("@");
  return `${local[0] ?? ""}${domain[0] ?? ""}`.toUpperCase() || "?";
}

/** A stable hue per email, so the same account gets the same chip on every visit. */
function accountHue(email: string): number {
  let hash = 0;
  for (let index = 0; index < email.length; index += 1) {
    hash = (hash * 31 + email.charCodeAt(index)) | 0;
  }
  return Math.abs(hash) % 360;
}

/** The two-letter chip for an email, coloured by a stable hue per address. */
function AccountChip({ email }: { readonly email: string }) {
  const hue = accountHue(email);
  return (
    <span
      role="img"
      aria-label={`Account ${accountInitials(email)}`}
      className="inline-flex size-4 shrink-0 items-center justify-center rounded-full text-3xs leading-none font-semibold"
      style={{ backgroundColor: `oklch(0.85 0.08 ${hue})`, color: `oklch(0.35 0.1 ${hue})` }}
    >
      {accountInitials(email)}
    </span>
  );
}

/**
 * The same mark the model picker uses for a native instance (provider glyph,
 * initials badge, accent); hub accounts have no instance, so they get the chip.
 */
function AccountAvatar({
  account,
  className,
}: {
  readonly account: LimitAccount;
  readonly className?: string;
}) {
  if (account.redeem) {
    return (
      <ProviderInstanceIcon
        driverKind={account.driver}
        displayName={
          account.displayName ??
          providerClients.get(account.driver)?.label ??
          String(account.driver)
        }
        accentColor={account.accentColor}
        acpRegistryIconUrl={account.iconUrl}
        showBadge={Boolean(account.displayName)}
        indicatorBackground="var(--popover)"
        className={cn("size-5", className)}
        iconClassName="size-4 text-foreground/80"
      />
    );
  }
  return account.email ? <AccountChip email={account.email} /> : null;
}

/**
 * Who an account is, without printing the email: the instance name when there
 * is one, else a two-letter chip. The address itself is revealed on demand in
 * the segment's popover.
 */
function AccountName({
  account,
  className,
}: {
  readonly account: LimitAccount;
  readonly className?: string;
}) {
  if (account.displayName) return <span className={className}>{account.displayName}</span>;
  if (account.email) {
    return (
      <span className={cn("inline-flex min-w-0 items-center", className)}>
        <AccountChip email={account.email} />
      </span>
    );
  }
  return (
    <span className={className}>
      {providerClients.get(account.driver)?.label ?? String(account.driver)}
    </span>
  );
}

/** "resets in 3d 4h" as a timer and the time: the refresh glyph belongs to the page's refresh button. */
function ResetsIn({ label }: { readonly label: string | null | undefined }) {
  if (!label) return null;
  return (
    <span className="inline-flex items-center gap-1">
      <TimerResetIcon aria-hidden className="size-3 shrink-0" />
      {label.startsWith("resets in ") ? <span className="sr-only">resets in </span> : null}
      {label.replace("resets in ", "")}
    </span>
  );
}

function Row({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-3">
      <span className="text-muted-foreground">{label}</span>
      <span className="min-w-0 text-foreground tabular-nums">{children}</span>
    </div>
  );
}

/**
 * Everything about one account in one window: plan, where it is signed in,
 * the email on request, reset time and share of the pool it restores, and the
 * reset-credit action. Opens on hover for a glance, on click to act.
 */
function SegmentPopover({
  account,
  window,
  reset,
  now,
  redeem,
  onRedeem,
}: {
  readonly account: LimitAccount;
  readonly window: LimitPoolMember["window"];
  readonly reset: LimitPoolWindow["resets"][number] | undefined;
  readonly now: number;
  /** Redeem state owned by the segment, since the confirm lives outside this popover. */
  readonly redeem: ReturnType<typeof useResetCredit> | null;
  readonly onRedeem: () => void;
}) {
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const remainingLabel = remainingPercentLabel(window);
  const resetsIn = formatResetsIn(window, now);
  const signedInOn = usePrivateComputers(account.environments);
  const source = usePrivateSource(account.sourceLabel);
  const where =
    signedInOn.length > 0 ? signedInOn.map((environment) => environment.label).join(", ") : source;
  const credits = currentResetCredits(account.limits.resetCredits, now);
  return (
    <div className="flex w-72 max-w-[calc(100vw-3rem)] flex-col gap-2.5 text-xs">
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="flex items-center gap-2 text-sm font-medium text-foreground">
          <AccountAvatar account={account} />
          <span className="truncate">
            {account.displayName ?? providerClients.get(account.driver)?.label ?? account.driver}
          </span>
          {account.incident ? (
            <a
              href={account.incident.url}
              target="_blank"
              rel="noreferrer"
              aria-label={`Provider incident: ${account.incident.title}`}
              className="inline-flex shrink-0 text-warning-foreground"
            >
              <AlertTriangleIcon className="size-3.5" aria-hidden />
            </a>
          ) : null}
        </span>
        {account.email ? (
          <RedactedSensitiveText
            value={account.email}
            ariaLabel="Toggle account email visibility"
            revealTooltip="Click to reveal email"
            hideTooltip="Click to hide email"
            className="w-fit"
          />
        ) : null}
      </div>
      <div className="flex flex-col gap-1 border-t border-border/60 pt-2.5">
        {account.plan ? <Row label="Plan">{account.plan}</Row> : null}
        {where ? (
          <Row label={account.environments.length > 0 ? "Signed in" : "Via"}>{where}</Row>
        ) : null}
      </div>
      <div className="flex flex-col gap-1 border-t border-border/60 pt-2.5">
        <Row label="Left">{remainingLabel}</Row>
        {account.asOf === undefined ? null : (
          <Row label="Read">
            {formatReadTime(account.asOf, now, (ms) => formatClockTime(ms, timestampFormat))}
          </Row>
        )}
        {window.resetsAt ? (
          <Row label="Resets">
            {formatUpcomingTimestamp(window.resetsAt, timestampFormat, now)}
            {resetsIn ? ` · ${resetsIn.replace("resets in ", "in ")}` : ""}
          </Row>
        ) : null}
        {reset && reset.at > now && reset.restoresPercent > 0 ? (
          <Row label="Restores">+{reset.restoresPercent}% of pool</Row>
        ) : null}
      </div>
      {credits?.availableCount && redeem ? (
        <div className="border-t border-border/60 pt-2.5 text-muted-foreground">
          <span className="flex items-center gap-3">
            <span className="tabular-nums">{resetCreditsSummary(credits, now, true)}</span>
            <Button
              size="xs"
              variant="outline"
              disabled={redeem.busy || !redeem.canManageProviders}
              className="ms-auto"
              onClick={onRedeem}
            >
              {redeem.busy ? "Using…" : "Use reset"}
            </Button>
          </span>
        </div>
      ) : null}
    </div>
  );
}

/**
 * One account's share of one pooled window: the segment, its popover, and the
 * reset confirm. The confirm is a sibling of the popover, not a child: dialogs
 * stack under popovers, and the popover closes as the confirm opens.
 */
function PoolSegment({
  account,
  window,
  reset,
  color,
  now,
  index,
  showAccountName,
}: {
  readonly account: LimitAccount;
  readonly window: LimitPoolMember["window"];
  readonly reset: LimitPoolWindow["resets"][number] | undefined;
  readonly color: string;
  readonly now: number;
  /** 1-based position in the bar, shown on the strip and its legend row to tie them together. */
  readonly index: number;
  /** False for a one-account pool: nothing to tell apart, so no name and no segment number. */
  readonly showAccountName: boolean;
}) {
  const [open, setOpen] = useState(false);
  const remaining = remainingPercent(window);
  const remainingLabel = remainingPercentLabel(window);
  const resetsIn = formatResetsIn(window, now);
  const credits = currentResetCredits(account.limits.resetCredits, now)?.availableCount ?? 0;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        openOnHover
        render={
          <button
            type="button"
            style={{ gridColumn: index, gridRow: 1 }}
            aria-label={`${account.displayName ?? (account.email ? accountInitials(account.email) : account.driver)}: ${remainingLabel} left${resetsIn ? `, ${resetsIn}` : ""}${account.asOf === undefined ? "" : `, ${formatAsOf(account.asOf, now)}`}${credits ? `, ${credits} reset ${credits === 1 ? "credit" : "credits"} banked` : ""}`}
            className={cn(
              "relative min-w-0 cursor-pointer overflow-hidden rounded-md bg-muted text-start outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background data-[popup-open]:ring-1 data-[popup-open]:ring-inset data-[popup-open]:ring-border",
              showAccountName ? "h-5 @2xl/pool:h-8" : "h-7",
            )}
          />
        }
      >
        {/* Translucent so the label reads over the fill for any provider colour and theme. */}
        <div
          aria-hidden
          className="absolute inset-y-0 left-0 rounded-md opacity-35"
          style={{
            width: `${remaining}%`,
            minWidth: isUsageWindowLimited(window) ? 0 : 2,
            backgroundColor: color,
          }}
        />
        {/* The spent share is hatched, not blank: it is what the countdown restores. */}
        {remaining < 100 && reset ? (
          <div
            aria-hidden
            className="absolute inset-y-0 right-0 opacity-20"
            style={{
              width: `${100 - remaining}%`,
              backgroundImage: `repeating-linear-gradient(135deg, ${color} 0 1px, transparent 1px 5px)`,
            }}
          />
        ) : null}
        {showAccountName ? (
          <span
            aria-hidden
            className="absolute inset-0 flex items-center justify-center text-3xs leading-none font-semibold text-foreground/80 tabular-nums @2xl/pool:hidden"
          >
            {index}
          </span>
        ) : null}
        <div
          className={cn(
            "relative h-full min-w-0 items-center gap-1.5 px-2 text-xs",
            showAccountName ? "hidden @2xl/pool:flex" : "flex",
          )}
        >
          {showAccountName ? (
            <AccountName
              account={account}
              className="min-w-0 truncate font-medium text-foreground"
            />
          ) : null}
          <span className="shrink-0 font-semibold text-foreground tabular-nums">
            {remainingLabel} left
          </span>
          {/* Countdown and badge get their own plate: fill and hatching run under them otherwise. */}
          {resetsIn || credits ? (
            <span className="ms-auto flex shrink-0 items-center gap-1.5 rounded-sm bg-background/85 px-1.5 py-0.5 text-2xs text-foreground tabular-nums">
              <ResetsIn label={resetsIn} />
              {credits ? (
                <>
                  {resetsIn ? (
                    <span aria-hidden className="text-muted-foreground">
                      ·
                    </span>
                  ) : null}
                  <span aria-hidden className="inline-flex items-center gap-0.5 font-semibold">
                    <TicketIcon className="size-3" aria-hidden />
                    {credits}
                  </span>
                </>
              ) : null}
            </span>
          ) : null}
        </div>
      </PopoverTrigger>
      {showAccountName ? (
        <LegendRow
          account={account}
          window={window}
          color={color}
          now={now}
          index={index}
          showIndex
        />
      ) : null}
      {account.redeem ? (
        <RedeemableSegmentPopup
          account={account}
          window={window}
          reset={reset}
          now={now}
          redeemAt={account.redeem}
          closePopover={() => setOpen(false)}
        />
      ) : (
        <PopoverPopup side="top" sideOffset={6}>
          <SegmentPopover
            account={account}
            window={window}
            reset={reset}
            now={now}
            redeem={null}
            onRedeem={() => {}}
          />
        </PopoverPopup>
      )}
    </Popover>
  );
}

/**
 * Below the strip at narrow widths: one row per account in bar order, carrying
 * the text the segment has no room for. Tapping a row opens the same popover
 * as its segment, so the two are one control with two handles.
 */
function LegendRow({
  account,
  window,
  color,
  now,
  index,
  showIndex,
}: {
  readonly account: LimitAccount;
  readonly window: LimitPoolMember["window"];
  readonly color: string;
  readonly now: number;
  readonly index: number;
  readonly showIndex: boolean;
}) {
  const remainingLabel = remainingPercentLabel(window);
  const resetsIn = formatResetsIn(window, now);
  const credits = currentResetCredits(account.limits.resetCredits, now)?.availableCount ?? 0;
  return (
    <PopoverTrigger
      style={{ gridColumn: "1 / -1", gridRow: index + 1 }}
      render={<Button variant="ghost" size="compact" />}
      className="min-w-0 @2xl/pool:hidden"
    >
      {showIndex ? (
        <span className="relative inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-3xs leading-none font-semibold text-foreground/80 tabular-nums">
          <span
            aria-hidden
            className="absolute inset-0 rounded-sm opacity-35"
            style={{ backgroundColor: color }}
          />
          <span className="sr-only">Segment </span>
          <span className="relative">{index}</span>
        </span>
      ) : null}
      <AccountName account={account} className="min-w-0 truncate font-medium text-foreground" />
      <span className="shrink-0 font-semibold text-foreground tabular-nums">
        {remainingLabel} left
      </span>
      <span className="ms-auto flex shrink-0 items-center gap-1.5 text-2xs text-muted-foreground tabular-nums">
        <ResetsIn label={resetsIn} />
        {credits ? (
          <>
            {resetsIn ? <span aria-hidden>·</span> : null}
            <span
              aria-hidden
              className="inline-flex items-center gap-0.5 font-semibold text-foreground"
            >
              <TicketIcon className="size-3" aria-hidden />
              {credits}
            </span>
            <span className="sr-only">
              {credits} reset {credits === 1 ? "credit" : "credits"} banked
            </span>
          </>
        ) : null}
      </span>
    </PopoverTrigger>
  );
}

/** Split out so the redeem hook only runs for accounts that can redeem. */
function RedeemableSegmentPopup({
  account,
  window,
  reset,
  now,
  redeemAt,
  closePopover,
}: {
  readonly account: LimitAccount;
  readonly window: LimitPoolMember["window"];
  readonly reset: LimitPoolWindow["resets"][number] | undefined;
  readonly now: number;
  readonly redeemAt: NonNullable<LimitAccount["redeem"]>;
  readonly closePopover: () => void;
}) {
  const redeem = useResetCredit(redeemAt.environmentId, redeemAt.input);
  return (
    <>
      <PopoverPopup side="top" sideOffset={6}>
        <SegmentPopover
          account={account}
          window={window}
          reset={reset}
          now={now}
          redeem={redeem}
          onRedeem={() => {
            closePopover();
            redeem.setConfirming(true);
          }}
        />
      </PopoverPopup>
      <ResetCreditDialog
        open={redeem.confirming}
        onOpenChange={redeem.setConfirming}
        onConfirm={() => void redeem.redeem()}
        disabled={!redeem.canManageProviders}
      />
      {/* The popover closed before the confirm, so the outcome needs a home outside it. */}
      {redeem.status ? (
        <span role="status" className="col-span-full text-xs text-muted-foreground">
          <AccountName account={account} className="font-medium text-foreground" /> {redeem.status}
        </span>
      ) : null}
    </>
  );
}

/**
 * One pooled window as equal-width segments, one per account, each filled by
 * the share of that account's quota still open. Equal widths are honest: every
 * account contributes the same share of the pool, whatever its plan.
 *
 * Wide, each segment carries its own label. Narrow, the bar is a bare strip
 * and a legend below lists the accounts in the same order; both open the
 * same popover.
 */
function PoolBar({
  pool,
  color,
  now,
}: {
  readonly pool: LimitPoolWindow;
  readonly color: string;
  readonly now: number;
}) {
  const restores = new Map(pool.resets.map((reset) => [reset.member.account.key, reset]));
  return (
    <div className="@container/pool min-w-0">
      <div
        className="grid gap-x-1 gap-y-1"
        style={{ gridTemplateColumns: `repeat(${pool.columns.length}, minmax(0, 1fr))` }}
      >
        {pool.columns.map((member, position) =>
          member.window ? (
            <PoolSegment
              key={member.account.key}
              account={member.account}
              window={member.window}
              reset={restores.get(member.account.key)}
              color={color}
              now={now}
              index={position + 1}
              showAccountName={pool.columns.length > 1}
            />
          ) : null,
        )}
      </div>
    </div>
  );
}

/**
 * Big pooled number and the segment bar. Accounts keep the same column across
 * windows; each segment's popover shows its own reset time and share restored.
 */
function PoolWindowCard({
  pool,
  color,
  now,
  label,
  description,
  note,
}: {
  readonly pool: LimitPoolWindow;
  readonly color: string;
  readonly now: number;
  readonly label?: string | undefined;
  readonly description?: string | undefined;
  /** A warning only this limit has, such as a shared pool running dry. */
  readonly note?: string | undefined;
}) {
  // The soonest reset that hands anything back; an untouched account resets to no effect.
  const nextRefill = pool.resets.find((reset) => reset.at > now && reset.restoresPercent > 0);
  return (
    <div className="grid grid-cols-1 items-center gap-x-4 gap-y-1.5 @min-[23rem]/account:grid-cols-[minmax(6rem,8.5rem)_minmax(0,1fr)]">
      <div className="flex flex-col gap-1">
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
          {label ?? pool.label}
          {pool.columns.length === 1 && pool.pace ? <PaceIcon pace={pool.pace} /> : null}
        </span>
        {pool.columns.length > 1 ? (
          <span className="flex items-baseline gap-2">
            <span className="text-lg font-semibold text-foreground tabular-nums">
              {remainingPercentLabel(pool)}
            </span>
            <span className="inline-flex items-center gap-2 text-sm text-muted-foreground">
              <span>left</span>
              {pool.pace ? <PaceIcon pace={pool.pace} /> : null}
            </span>
          </span>
        ) : null}
        {nextRefill && pool.columns.length > 1 ? (
          <span className="text-xs font-medium text-foreground tabular-nums">
            <TimerResetIcon aria-hidden className="mr-1 inline size-3 align-[-0.125em]" />+
            {nextRefill.restoresPercent}%
          </span>
        ) : null}
      </div>
      <div className="min-w-0">
        <PoolBar pool={pool} color={color} now={now} />
        {pool.kind === "weekly" &&
          pool.members.map(({ account, window }) => {
            if (
              window.lastWeekUsedPercent === undefined ||
              window.restartedAt !== undefined ||
              account.asOf !== undefined ||
              account.limits.refreshing ||
              account.limits.unavailable
            )
              return null;
            return (
              <p key={account.key} className="mt-1 text-xs text-muted-foreground tabular-nums">
                {pool.columns.length > 1 ? (
                  <>
                    <AccountName account={account} className="font-medium" /> ·{" "}
                  </>
                ) : null}
                Last week by now: {Math.round(100 - window.lastWeekUsedPercent)}% left
              </p>
            );
          })}
      </div>
      {description ? (
        <p className="text-xs text-muted-foreground col-span-full">{description}</p>
      ) : null}
      {note ? <p className="text-xs text-warning-foreground col-span-full">{note}</p> : null}
    </div>
  );
}

function IncidentLink({ incident }: { readonly incident: LimitAccount["incident"] }) {
  if (!incident) return null;
  return (
    <a
      href={incident.url}
      target="_blank"
      rel="noreferrer"
      className="flex min-w-0 items-center gap-1.5 text-xs text-warning-foreground underline-offset-2 hover:underline"
    >
      <AlertTriangleIcon className="size-3.5 shrink-0" aria-hidden />
      <span className="truncate">{incident.title}</span>
    </a>
  );
}

function poolSummary(pool: LimitPool, now: number) {
  const verdicts = pool.accounts.map((account) => ({ account, ...planVerdict(account, now) }));
  const first = verdicts.sort((a, b) => b.priority - a.priority)[0];
  const headline = !first?.text
    ? ""
    : pool.accounts.length > 1 && first.account.displayName
      ? `${first.account.displayName} · ${first.text}`
      : first.text;
  return {
    pool,
    headline,
    attention: first?.attention ?? false,
  };
}

/** The next reset of each account window, across the plans already visible on Limits. */
function UpcomingResets({
  plans,
  now,
}: {
  readonly plans: ReadonlyArray<{ readonly pool: LimitPool }>;
  readonly now: number;
}) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const resets = plans
    .flatMap(({ pool }) =>
      displayLimitWindows(pool).flatMap((window) =>
        window.resets.flatMap(({ member, at }) =>
          at > now ? [{ plan: pool.key, ...member, at }] : [],
        ),
      ),
    )
    .sort((a, b) => a.at - b.at);
  const next = resets[0];
  if (!next) return null;
  const when = (at: number) =>
    formatUpcomingTimestamp(new Date(at).toISOString(), timestampFormat, now);
  const limitName = ({ account, window }: LimitPoolMember) =>
    (account.driver === "cursor" ? cursorUsageWindowDetails(window.id)?.label : null) ??
    window.label;
  const clock = (ms: number) => formatClockTime(ms, timestampFormat);
  return (
    <div className="mb-2">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <Button
          size="sm"
          variant="ghost"
          aria-label="Upcoming resets"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          onClick={() => setOpen(!open)}
        >
          <ChevronRightIcon aria-hidden className={cn("size-3.5", open && "rotate-90")} />
          Upcoming resets
          <span className="text-xs font-normal text-muted-foreground tabular-nums">
            {resets.length}
          </span>
        </Button>
        {!open ? (
          <span className="inline-flex min-w-0 flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
            <AccountName account={next.account} className="truncate" />
            <span className="truncate">{limitName(next)}</span>
            <span className="tabular-nums">{when(next.at)}</span>
            {next.account.asOf !== undefined ? (
              <span>{formatAsOf(next.account.asOf, now, clock)}</span>
            ) : null}
          </span>
        ) : null}
      </div>
      {open ? (
        <ol
          id={listId}
          aria-label="Upcoming resets"
          className="mt-1 max-h-[40dvh] divide-y divide-border/60 overflow-y-auto"
        >
          {resets.map(({ at, window, account, plan }) => {
            const driver = providerClients.get(account.driver)?.label ?? account.driver;
            return (
              <li key={JSON.stringify([plan, account.key, window.kind, window.id])}>
                <button
                  type="button"
                  className="grid min-h-9 w-full cursor-pointer grid-cols-[minmax(0,1fr)_fit-content(40%)_auto] items-center gap-x-3 gap-y-0.5 rounded-md px-2 py-1.5 text-start text-xs wrap-anywhere hover:bg-accent/45 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring @2xl/plans:grid-cols-[12rem_minmax(0,1.2fr)_minmax(0,1fr)_7rem_auto]"
                  onClick={() => {
                    // The sidebar's plan shortcut clears filters. This plan is already in the list.
                    const target = document.getElementById(usageLimitsPlanId(plan));
                    target?.focus({ preventScroll: true });
                    target?.scrollIntoView({ block: "start" });
                  }}
                >
                  <time dateTime={window.resetsAt} className="font-medium tabular-nums">
                    {when(at)}
                  </time>
                  <span className="col-start-1 row-start-2 flex min-w-0 items-center gap-1.5 @2xl/plans:col-auto @2xl/plans:row-auto">
                    <AccountName account={account} className="truncate" />
                    {(account.displayName || account.email) && account.displayName !== driver ? (
                      <span className="truncate text-muted-foreground">{driver}</span>
                    ) : null}
                  </span>
                  <span className="col-start-2 row-start-2 text-end text-muted-foreground @2xl/plans:col-auto @2xl/plans:row-auto @2xl/plans:text-start">
                    {limitName({ account, window })}
                  </span>
                  <span className="col-start-2 row-start-1 text-end tabular-nums @2xl/plans:col-auto @2xl/plans:row-auto">
                    {remainingPercentLabel(window)} left
                    {account.asOf !== undefined ? (
                      <span className="block text-muted-foreground">
                        {formatAsOf(account.asOf, now, clock)}
                      </span>
                    ) : null}
                  </span>
                  <ArrowDownIcon
                    aria-hidden
                    className="row-span-2 size-3.5 text-muted-foreground @2xl/plans:row-span-1"
                  />
                </button>
              </li>
            );
          })}
        </ol>
      ) : null}
    </div>
  );
}

function PoolSection({
  pool,
  now,
  startsNewChats,
  headline,
  attention,
}: {
  readonly headline: string;
  readonly attention: boolean;
  readonly pool: LimitPool;
  readonly now: number;
  /** Of the user's accounts of this provider, the one new chats start on. */
  readonly startsNewChats: boolean;
}) {
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const color = barColor(pool.driver);
  const activity = pool.accounts.flatMap((account) => {
    const key = planActivityKey(account, now);
    return key ? [{ key, name: account.displayName, account }] : [];
  });
  const label = pool.label ?? providerClients.get(pool.driver)?.label ?? String(pool.driver);
  const windows = displayLimitWindows(pool);
  const clock = (ms: number) => formatClockTime(ms, timestampFormat);
  const incidents = [
    ...new Map(
      [...pool.accounts, ...pool.unread].flatMap((account) =>
        account.incident === undefined ? [] : [[account.incident.url, account.incident] as const],
      ),
    ).values(),
  ];
  const older = pool.accounts.flatMap((account) => {
    if (account.asOf === undefined) return [];
    const name = pool.accounts.length > 1 ? `${account.displayName ?? label} · ` : "";
    const status = account.limits.refreshing ? "Refreshing · reading" : "Reading";
    return [`${name}${status} ${formatAsOf(account.asOf, now, clock)}`];
  });
  return (
    <section className="@container/account flex min-w-0 flex-col gap-2 wrap-anywhere">
      <h2 className="flex flex-wrap items-center gap-2 text-sm font-semibold text-foreground">
        <ProviderInstanceIcon
          driverKind={pool.driver}
          displayName={label}
          acpRegistryIconUrl={limitPoolIconUrl(pool)}
          indicatorBackground="var(--background)"
          className="size-5"
          iconClassName="size-4 text-foreground/80"
        />
        {label}
        {startsNewChats ? (
          <span className="text-xs font-normal text-muted-foreground">New chats start here</span>
        ) : null}
      </h2>
      {headline ? (
        <p
          className={cn(
            "text-xs leading-normal",
            attention ? "font-medium text-warning-foreground" : "text-muted-foreground",
          )}
        >
          {headline}
        </p>
      ) : null}
      {incidents.map((incident) => (
        <IncidentLink key={incident.url} incident={incident} />
      ))}
      {older.length > 0 ? (
        <p className="text-xs text-muted-foreground tabular-nums">{older.join(" · ")}</p>
      ) : null}
      {mistralPayAsYouGoNotices(windows).map((notice) => (
        <p key={notice} className="text-xs text-muted-foreground">
          {notice}
        </p>
      ))}
      {pool.accounts.map((account) => {
        // An older reading stopped counting when it was read; its pace says nothing now.
        const tip = account.asOf === undefined ? bankedResetTip(account.limits, now) : null;
        return tip ? (
          <BankedResetTipLine
            key={`banked:${account.key}`}
            account={account}
            tip={tip}
            text={describeBankedResetTip(tip, account.displayName ?? label, now, clock)}
          />
        ) : null;
      })}
      {windows.map((window) => {
        const details = pool.driver === "cursor" ? cursorUsageWindowDetails(window.id) : undefined;
        const shared = borrowedPoolForecast(pool.driver, window, now);
        return (
          <PoolWindowCard
            key={`${window.kind}:${window.id}`}
            pool={window}
            color={color}
            now={now}
            label={details?.label}
            description={details?.description ?? monthlyBudgetDetail(window)}
            note={shared ? describeLimitForecast(shared, now, clock).text : undefined}
          />
        );
      })}
      {pool.accounts.flatMap((account) => {
        const balance = account.limits.balance;
        if (balance === undefined) return [];
        return [
          <div
            key={`balance:${account.key}`}
            className="flex flex-col gap-1 border-t border-border/60 pt-2"
          >
            <div className="flex items-baseline justify-between gap-3">
              <span className="text-sm font-medium text-foreground">
                {balance.label ?? "Balance"}
              </span>
              <span className="text-sm font-medium tabular-nums text-foreground">
                {formatUsageBalance(balance)}
              </span>
            </div>
            {pool.accounts.length > 1 ? (
              <span className="text-xs text-muted-foreground">{account.displayName ?? label}</span>
            ) : null}
          </div>,
        ];
      })}
      {activity.map(({ key, name, account }) => (
        <PlanActivity
          key={key}
          query={key}
          account={account}
          now={now}
          label={pool.accounts.length > 1 ? name : null}
        />
      ))}
      {pool.unread.map((account) => (
        <UnreadPlan key={account.key} account={account} />
      ))}
    </section>
  );
}

/**
 * When an account's banked reset is worth spending this period. Once the limit is spent with days
 * to go, the line carries the redeem itself.
 */
function BankedResetTipLine({
  account,
  tip,
  text,
}: {
  readonly account: LimitAccount;
  readonly tip: BankedResetTip;
  readonly text: string;
}) {
  const spent = tip.kind === "now" && tip.out;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
      <p
        className={cn(
          "flex min-w-0 items-start gap-1.5",
          spent ? "text-foreground" : "text-muted-foreground",
        )}
      >
        <TicketIcon aria-hidden className="mt-0.5 size-3 shrink-0" />
        <span>{text}</span>
      </p>
      {spent && account.redeem ? (
        <UseBankedReset account={account} redeemAt={account.redeem} />
      ) : null}
    </div>
  );
}

function UseBankedReset({
  account,
  redeemAt,
}: {
  readonly account: LimitAccount;
  readonly redeemAt: NonNullable<LimitAccount["redeem"]>;
}) {
  const redeem = useResetCredit(redeemAt.environmentId, redeemAt.input);
  return (
    <>
      <Button
        size="xs"
        variant="outline"
        disabled={redeem.busy || !redeem.canManageProviders}
        onClick={() => redeem.setConfirming(true)}
      >
        {redeem.busy ? "Using…" : "Use reset"}
      </Button>
      <ResetCreditDialog
        open={redeem.confirming}
        onOpenChange={redeem.setConfirming}
        onConfirm={() => void redeem.redeem()}
        disabled={!redeem.canManageProviders}
      />
      {redeem.status ? (
        <span role="status" className="text-muted-foreground">
          <AccountName account={account} className="font-medium text-foreground" /> {redeem.status}
        </span>
      ) : null}
    </>
  );
}

/** Where an account without a sign-in of its own is read from; it can name a computer. */
function usePrivateSource(label: string | null) {
  const privateLabel = usePrivacyLabel();
  return label && privateLabel("Computer", label, label);
}

/** A plan that read no numbers keeps its place with its one-line notice. */
function UnreadPlan({ account }: { readonly account: LimitAccount }) {
  const where = usePrivateSource(account.sourceLabel);
  return (
    <div className="flex flex-col gap-1 border-t border-border/60 pt-2 text-xs">
      <span className="flex min-w-0 items-center gap-2 text-sm font-medium text-foreground">
        <AccountAvatar account={account} />
        <AccountName account={account} className="min-w-0 wrap-anywhere" />
      </span>
      {account.plan || where ? (
        <span className="text-muted-foreground">
          {[account.plan, where].filter(Boolean).join(" · ")}
        </span>
      ) : null}
      <span className="text-muted-foreground">{account.notice}</span>
      {account.limits.requiredApiKey && account.redeem && "instanceId" in account.redeem.input ? (
        <Link
          to="/settings/providers"
          search={{
            environmentId: account.redeem.environmentId,
            instanceId: account.redeem.input.instanceId,
          }}
          className="self-start text-foreground underline underline-offset-2"
        >
          Add {account.limits.requiredApiKey} in provider settings
        </Link>
      ) : null}
    </div>
  );
}

/**
 * One storage reading with the name and check time on the
 * left, the share used as a bar on the right.
 */
function StorageCard({
  storage,
  now,
}: {
  readonly storage: StorageUsageSnapshot;
  readonly now: number;
}) {
  const text = describeStorage(storage, now);
  return (
    <div className="grid items-center gap-x-6 gap-y-2 border-t border-border/60 py-2 wrap-anywhere md:grid-cols-[11rem_minmax(0,1fr)]">
      <div className="flex flex-col gap-1">
        <span className="flex items-center gap-2 text-sm font-medium text-foreground">
          <CloudIcon aria-hidden className="size-4 shrink-0 text-foreground/80" />
          {storage.label}
        </span>
        <span className="text-xs text-muted-foreground tabular-nums">{text.checked}</span>
      </div>
      <div className="flex min-w-0 flex-col gap-1.5">
        <div
          role="img"
          aria-label={`${storage.label}: ${text.used}`}
          className="relative h-5 overflow-hidden rounded-md bg-muted"
        >
          <div
            aria-hidden
            className="absolute inset-y-0 left-0 rounded-md bg-foreground opacity-35"
            style={{ width: `${text.usedShare * 100}%`, minWidth: storage.usedBytes > 0 ? 2 : 0 }}
          />
        </div>
        <span className="flex flex-wrap items-baseline gap-x-2 text-xs text-muted-foreground tabular-nums">
          <span className="font-medium text-foreground">{text.used}</span>
          {text.trash ? <span>· {text.trash}</span> : null}
        </span>
      </div>
      {storage.error ? (
        <p className="text-xs text-warning-foreground md:col-span-2">
          Could not refresh: {storage.error}
        </p>
      ) : null}
    </div>
  );
}

/** Cloud storage the selected machines report, after the plan cards. */
function StorageSection({
  presentations,
  now,
}: {
  readonly presentations: Parameters<typeof collectStorage>[0];
  readonly now: number;
}) {
  const storage = collectStorage(presentations);
  if (storage.length === 0) return null;
  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-sm font-medium text-foreground">Storage</h2>
      {storage.map((entry) => (
        <StorageCard key={entry.label} storage={entry} now={now} />
      ))}
    </section>
  );
}

/**
 * The section of the plan a sidebar ring asked for. Rings leave out plans that read nothing, so
 * beside a signed-out account the same plan can have another key here.
 */
function sectionOfRing(
  ring: string,
  pools: readonly LimitPool[],
  presentations: Parameters<typeof collectLimitAccounts>[0],
  now: number,
): string {
  const asked = collectLimitPools(collectLimitAccounts(presentations, { now }), now).find(
    (pool) => pool.key === ring,
  );
  const sources = new Set(asked?.accounts.flatMap((account) => account.sourceKeys));
  return (
    pools.find((pool) =>
      pool.accounts.some((account) => account.sourceKeys.some((key) => sources.has(key))),
    )?.key ?? ring
  );
}

/**
 * Subscription quota across every connected environment's providers and hubs,
 * pooled per provider. The page advances `now` while visible; readings that
 * arrive live advance it as well (see `limitsClock`).
 */
export function UsageLimitsSection({
  selectedEnvironmentIds,
  hiddenProviders,
  now,
  cursorPrompt,
}: {
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly hiddenProviders: ReadonlySet<UsageProviderKind>;
  readonly now: number;
  readonly cursorPrompt?: ReactNode;
}) {
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const labels = useAtomValue(displayLabelsAtom);
  // Hidden programs leave both native accounts and hub accounts, so their
  // bars, notices, and external links all drop out together.
  const selected = new Map(
    [...presentations].flatMap(([id, presentation]) => {
      if (selectedEnvironmentIds !== null && !selectedEnvironmentIds.has(id)) return [];
      const config = presentation.serverConfig;
      const label = labels.get(id) ?? presentation.entry.target.label;
      const named = { ...presentation, entry: { target: { label } } };
      if (hiddenProviders.size === 0 || config === null) return [[id, named] as const];
      return [
        [
          id,
          {
            ...named,
            serverConfig: {
              ...config,
              providers: config.providers.filter(
                ({ driver, instanceId }) =>
                  !isUsageProgramHidden(
                    hiddenProviders,
                    driver,
                    harnessMascotAgentId(
                      driver,
                      config.settings.providerInstances[instanceId]?.config,
                    ),
                  ),
              ),
              // A hub left with no visible accounts is dropped, not reported as empty.
              usageLimitSources: config.usageLimitSources?.flatMap((source) => {
                const accounts = source.accounts.filter(
                  (account) => !isUsageProgramHidden(hiddenProviders, account.driver),
                );
                return accounts.length === 0 && source.accounts.length > 0
                  ? []
                  : [{ ...source, accounts }];
              }),
            },
          },
        ] as const,
      ];
    }),
  );
  return <UsageLimitsPooled presentations={selected} now={now} cursorPrompt={cursorPrompt} />;
}

/**
 * Accounts pooled per provider: what is open across all of them, who resets
 * next, and how much of the pool that hands back. Answers "can I keep going"
 * before "on which account".
 */
function UsageLimitsPooled({
  presentations,
  now,
  cursorPrompt,
}: {
  readonly presentations: Parameters<typeof collectLimitAccounts>[0];
  readonly now: number;
  readonly cursorPrompt?: ReactNode;
}) {
  // Plans that read nothing stay listed, each with its notice.
  const hidden = usePrivacyMode();
  const accountName = useAccountName();
  const privateLabel = usePrivacyLabel();
  // Merge subscriptions by their real identifiers before naming the rows and segments.
  const readings = collectLimitAccounts(presentations, { withNotices: true, now });
  const accounts = hidden
    ? readings.map((account) => ({
        ...account,
        displayName:
          account.displayName != null
            ? accountName(account.key, account.displayName, account.driver)
            : account.email
              ? privateLabel("Account", account.key, account.email)
              : null,
        email: undefined,
      }))
    : readings;
  // The page moves `now` on open and refresh; live readings move it too.
  const clock = limitsClock(
    accounts.filter((account) => account.notice === undefined),
    now,
  );
  // The plans in use most come first. One running out says so in its own card.
  const use = recentUseBySource(presentations);
  const pools = limitPoolsByUse(collectLimitPools(accounts, clock, use), use).map((pool) =>
    poolSummary(pool, clock),
  );
  // Notices combine computer, provider and hub names into one sentence.
  const notices = collectLimitNotices(
    new Map(
      Array.from(presentations, ([id, presentation]) => {
        const label = privateLabel("Computer", id, presentation.entry.target.label);
        const config = presentation.serverConfig;
        if (!hidden || !config) return [id, presentation] as const;
        const serverConfig = {
          ...config,
          providers: config.providers?.map((provider) => ({
            ...provider,
            displayName: accountName(
              provider.instanceId,
              provider.displayName ?? provider.driver,
              provider.driver,
            ),
          })),
          usageLimitSources: config.usageLimitSources?.map((source) => ({
            ...source,
            label:
              source.label === "Proxy hub"
                ? source.label
                : privateLabel("Account", source.id, source.label),
          })),
        };
        return [id, { ...presentation, serverConfig, entry: { target: { label } } }] as const;
      }),
    ),
    clock,
  );
  const startsNewChats = newSessionAccountKeys(presentations, clock);
  const externalLinks = collectExternalUsageLinks(presentations);
  // A ring in the sidebar's status dock opens this tab on its plan.
  const focusedRing = useUsageLimitsFocus();
  const focusedPlan =
    focusedRing &&
    sectionOfRing(
      focusedRing,
      pools.map(({ pool }) => pool),
      presentations,
      clock,
    );
  useEffect(() => {
    if (focusedPlan === null) return;
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    document
      .getElementById(usageLimitsPlanId(focusedPlan))
      ?.scrollIntoView({ block: "start", behavior: reduceMotion ? "auto" : "smooth" });
    clearUsageLimitsFocus();
  }, [focusedPlan]);
  const cursorPromptAt =
    Math.max(
      pools.findLastIndex(({ pool }) => pool.driver === "codex"),
      pools.findLastIndex(({ pool }) => pool.driver === "claudeAgent"),
    ) + 1;
  return (
    <div className="flex flex-col gap-8">
      {pools.length === 0 && notices.length === 0 && !cursorPrompt && externalLinks.length === 0 ? (
        <NoLimits presentations={presentations} />
      ) : null}
      {pools.length > 0 ? (
        <div className="@container/plans">
          <UpcomingResets plans={pools} now={clock} />
          <AnnouncedReset
            presentations={presentations}
            accounts={pools.flatMap(({ pool }) => pool.accounts)}
            now={clock}
          />
          <div className="grid grid-cols-1 items-start gap-x-7 gap-y-4 @min-[57rem]/plans:grid-cols-2">
            {pools.map(({ pool, headline, attention }, index) => (
              <Fragment key={pool.key}>
                {cursorPrompt && index === cursorPromptAt ? (
                  <div className="col-span-full">{cursorPrompt}</div>
                ) : null}
                <div
                  id={usageLimitsPlanId(pool.key)}
                  tabIndex={-1}
                  className="scroll-mt-6 min-w-0 border-t border-border pt-2.5"
                >
                  <PoolSection
                    pool={pool}
                    now={clock}
                    headline={headline}
                    attention={attention}
                    startsNewChats={pool.accounts.some((account) =>
                      account.sourceKeys.some((key) => startsNewChats.has(key)),
                    )}
                  />
                </div>
              </Fragment>
            ))}
          </div>
        </div>
      ) : null}
      {cursorPromptAt === pools.length ? cursorPrompt : null}
      <StorageSection presentations={presentations} now={clock} />
      {externalLinks.map((link) => (
        <section
          key={link.url}
          className="flex flex-wrap items-center justify-between gap-3 border-t border-border/60 pt-2.5"
        >
          <div className="flex min-w-0 flex-1 items-center gap-3">
            {link.url === CHATGPT_USAGE_URL ? (
              <OpenAI className="size-5 shrink-0" aria-hidden="true" />
            ) : null}
            <div className="min-w-0 space-y-1">
              <h2 className="text-sm font-medium">{link.label}</h2>
              {link.url === CHATGPT_USAGE_URL ? (
                <p className="text-xs text-muted-foreground">
                  View usage in ChatGPT with your connected account.
                </p>
              ) : link.message ? (
                <p className="max-w-xl text-xs text-muted-foreground">{link.message}</p>
              ) : null}
            </div>
          </div>
          <Button
            variant="ghost-muted"
            size="xs"
            onClick={() => void ensureLocalApi().shell.openExternal(link.url)}
          >
            Manage usage
            <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
          </Button>
        </section>
      ))}
      <LimitNotices notices={notices} />
    </div>
  );
}

/** A cached catalog can outlive its connection. Only live answers rule out plan limits. */
function NoLimits({
  presentations,
}: {
  readonly presentations: Parameters<typeof collectLimitAccounts>[0];
}) {
  const unheard = [...presentations.values()].filter(
    ({ serverConfig, connection }) =>
      serverConfig === null || (connection !== undefined && connection.phase !== "connected"),
  );
  // Right after a start the catalog of the last visit is there before the connection.
  const loading = unheard.some(
    ({ serverConfig, connection }) =>
      connection?.phase === "connecting" ||
      (serverConfig === null && connection?.phase === "connected"),
  );
  const noneHeard = unheard.length > 0 && unheard.length === presentations.size;
  return (
    <div className="py-8">
      {loading ? (
        <ListState loading title="Loading limits…" />
      ) : (
        <ListState
          align="center"
          title="No limits to show"
          description={
            noneHeard
              ? unheard.length === 1
                ? "This computer is not connected."
                : "These computers are not connected."
              : `None of the agents on ${unheard.length > 0 ? "the connected" : "these"} computers report a plan limit.`
          }
        >
          {noneHeard ? null : (
            <Button variant="outline" size="sm" render={<Link to="/settings/providers" />}>
              Sign in to an agent
            </Button>
          )}
        </ListState>
      )}
    </div>
  );
}

/** Sources and providers that could not be read, so a missing bar is not mistaken for a full one. */
function LimitNotices({ notices }: { readonly notices: readonly string[] }) {
  if (notices.length === 0) return null;
  return (
    <Alert variant="warning" controlAlignment="first-line">
      <AlertTriangleIcon />
      {notices.map((notice) => (
        <AlertTitle key={notice} className="break-words">
          {notice}
        </AlertTitle>
      ))}
    </Alert>
  );
}
