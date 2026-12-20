import { planActivityKey, planVerdict } from "@t3tools/client-runtime/state/usage-contributors";
import { PlanActivity, PlanDetails } from "./PlanActivity";
import { getProviderClient } from "../../lib/providerClients";
import { useEnvironmentDisplayLabels } from "../../state/environment-labels";
import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId, type StorageUsageSnapshot } from "@t3tools/contracts";
import {
  collectLimitAccounts,
  collectExternalUsageLinks,
  collectLimitNotices,
  collectLimitPools,
  cursorUsageWindowDetails,
  formatAsOf,
  formatReadTime,
  formatUsageBalance,
  isUsageWindowAlmostOut,
  mistralPayAsYouGoNotices,
  monthlyBudgetDetail,
  usedPercentLabel,
  type LimitPool,
  type LimitPoolWindow,
  type LimitPoolMember,
  formatResetsIn,
  recentUseBySource,
  limitPoolIconUrl,
} from "@t3tools/shared/usageLimits";
import { newSessionAccountKeys } from "@t3tools/shared/accountBalance";
import { collectStorage, describeStorage } from "@t3tools/shared/storageUsage";
import {
  bankedResetTip,
  borrowedPoolForecast,
  currentResetCredits,
  describeBankedResetTip,
  describeLimitForecast,
} from "@t3tools/shared/usageLimitForecast";
import { Fragment, type ReactNode, useState } from "react";
import { type LayoutChangeEvent, Linking, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/AppActivityIndicator";
import { EmptyState } from "../../components/EmptyState";
import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { ProviderIcon } from "../../components/ProviderIcon";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { environmentPresentations } from "../../state/presentation";
import {
  LIMIT_TONE_COLOR,
  limitTone,
  resetsInLabel,
  summarizeProviderLimits,
  type ProviderLimits,
} from "./limitsGlance";
import { ResetCredits } from "./UsageLimitsSection";
import { useVisibleMinuteClock } from "../threads/use-visible-second-clock";

const BUILT_IN_DRIVER_LABEL: Partial<Record<string, string>> = {
  codex: "Codex",
  claudeAgent: "Claude",
  antigravity: "Antigravity",
};
const providerLabel = (driver: string) =>
  BUILT_IN_DRIVER_LABEL[driver] ?? getProviderClient(driver)?.label ?? driver;

type Verdict = ReturnType<typeof planVerdict>;

/** Most urgent first; equal priorities keep their incoming order. */
function byUrgency<T>(items: readonly T[], priority: (item: T) => number): T[] {
  return items
    .map((item, index) => ({ item, index, priority: priority(item) }))
    .sort((a, b) => b.priority - a.priority || a.index - b.index)
    .map(({ item }) => item);
}

/** Content width from which two columns still show every line in full; below it, one column. */
const TWO_COLUMN_MIN_WIDTH = 880;
const COLUMN_GAP = 24;

/** The laid-out content width, read from layout rather than the window so insets and panes count. */
function useContentWidth() {
  const [width, setWidth] = useState(0);
  const onLayout = (event: LayoutChangeEvent) =>
    setWidth(Math.round(event.nativeEvent.layout.width));
  return { width, onLayout, wide: width >= TWO_COLUMN_MIN_WIDTH };
}

const sentenceCase = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** One limit as a labelled bar of the share used, with an optional muted line under it. */
function LimitBar({
  label,
  window,
  meta,
}: {
  readonly label: string;
  readonly window: LimitPoolMember["window"] | LimitPoolWindow;
  readonly meta: string | null;
}) {
  const used = usedPercentLabel(window);
  return (
    <View className="gap-1.5">
      <View className="flex-row items-baseline gap-3">
        <Text className="min-w-0 flex-1 text-sm text-foreground">{label}</Text>
        <Text className="shrink-0 text-sm font-t3-medium tabular-nums text-foreground">{used}</Text>
      </View>
      <View
        accessible
        accessibilityRole="progressbar"
        accessibilityLabel={`${label}: ${used}`}
        className="h-2 overflow-hidden rounded-full bg-subtle"
      >
        <View
          className="h-full rounded-full"
          style={{
            width: `${Math.max(window.usedPercent, window.usedPercent > 0 ? 2 : 0)}%`,
            ...(isUsageWindowAlmostOut(window) ? { maxWidth: "99%" } : {}),
            backgroundColor: LIMIT_TONE_COLOR[limitTone(window.usedPercent)],
          }}
        />
      </View>
      {meta ? <Text className="text-xs tabular-nums text-foreground-muted">{meta}</Text> : null}
    </View>
  );
}

/**
 * One provider: a verdict on what needs action, then its windows as bars of
 * the share used, in the provider's own order, each with when it resets. A
 * row opens the account behind it, most urgent account first. A plan that
 * read nothing keeps a row with its notice, so it never just vanishes.
 */
function ProviderLimitsCard({
  pool,
  limits,
  now,
  environmentIds,
  startsNewChats,
  verdicts,
}: {
  readonly pool: LimitPool;
  /** Null when no plan in the section has numbers to draw. */
  readonly limits: ProviderLimits | null;
  readonly now: number;
  readonly environmentIds: readonly string[] | null;
  /** Of the user's accounts of this provider, the one new chats start on. */
  readonly startsNewChats: boolean;
  readonly verdicts: ReadonlyMap<string, Verdict>;
}) {
  const navigation = useNavigation();
  const windows = limits?.windows ?? [];
  const accounts = [...pool.accounts, ...pool.unread];
  const plan = accounts.length === 1 ? accounts[0]?.plan : undefined;
  const accountName = (account: LimitPool["accounts"][number]) =>
    account.displayName ??
    `Account ${accounts.findIndex((candidate) => candidate.key === account.key) + 1}`;
  const ranked = byUrgency(
    pool.accounts,
    (account) => verdicts.get(account.key)?.priority ?? Number.NEGATIVE_INFINITY,
  );
  const rank = new Map(ranked.map((account, index) => [account.key, index]));
  // The verdict is the card's one forecast: a sentence for each account that
  // needs action, else the most urgent account's, named when the pool has several.
  const flagged = ranked.filter((account) => verdicts.get(account.key)?.attention);
  const verdictLines = (flagged.length ? flagged : ranked.slice(0, 1)).flatMap((account) => {
    const verdict = verdicts.get(account.key);
    return verdict?.text ? [{ account, verdict }] : [];
  });
  // With one account, its per-window rows would only repeat the bars above them, so the
  // card ends in a single row that opens the account instead.
  const soleAccountWindow =
    pool.accounts.length === 1 && pool.unread.length === 0
      ? windows.find((window) => window.members.length === 1)
      : undefined;
  const soleMember = soleAccountWindow?.members[0];
  const incidents = [
    ...new Map(
      accounts.flatMap((account) =>
        account.incident === undefined ? [] : [[account.incident.url, account.incident] as const],
      ),
    ).values(),
  ];
  const openAccount = (window: LimitPoolWindow, member: LimitPoolMember) => {
    navigation.navigate("SettingsSheet", {
      screen: "SettingsContent",
      params: {
        screen: "SettingsUsageAccount",
        initial: false,
        params: {
          accountKey: member.account.key,
          windowId: window.id,
          windowKind: window.kind,
          environmentIds,
        },
      },
    });
  };
  return (
    <View className="gap-4 rounded-[24px] border-continuous bg-grouped-card p-4">
      <View className="gap-1.5">
        <View className="flex-row items-center gap-2">
          <ProviderIcon provider={pool.driver} iconUrl={limitPoolIconUrl(pool)} size={18} />
          <Text
            accessibilityRole="header"
            className="min-w-0 flex-1 text-base font-t3-bold text-foreground"
          >
            {pool.label ?? providerLabel(pool.driver)}
          </Text>
          {startsNewChats ? (
            <Text className="shrink-0 text-xs text-foreground-muted">New chats start here</Text>
          ) : accounts.length > 1 ? (
            <Text className="shrink-0 text-xs text-foreground-muted">
              {accounts.length} accounts
            </Text>
          ) : plan ? (
            <Text className="max-w-[60%] text-right text-xs text-foreground-muted">{plan}</Text>
          ) : null}
        </View>
        {verdictLines.map(({ account, verdict }) => (
          <Text
            key={`verdict:${account.key}`}
            className={
              verdict.attention
                ? "text-sm font-t3-medium text-warning-foreground"
                : "text-sm text-foreground"
            }
          >
            {pool.accounts.length > 1 ? `${accountName(account)}: ${verdict.text}` : verdict.text}
          </Text>
        ))}
      </View>
      {incidents.map((incident) => (
        <Pressable
          key={incident.url}
          accessibilityRole="link"
          accessibilityLabel={`Provider incident: ${incident.title}`}
          onPress={() => void Linking.openURL(incident.url).catch(() => undefined)}
          className="min-h-11 flex-row items-center gap-2 active:opacity-60"
        >
          <SymbolView
            name="exclamationmark.triangle"
            size={15}
            tintColorClassName="accent-warning-foreground"
          />
          <Text className="min-w-0 flex-1 text-sm text-warning-foreground">{incident.title}</Text>
        </Pressable>
      ))}
      {mistralPayAsYouGoNotices(windows).map((notice) => (
        <Text key={notice} className="text-sm text-foreground-muted">
          {notice}
        </Text>
      ))}
      {ranked.map((account) => {
        // An older reading stopped counting when it was read; its pace says nothing now.
        const tip = account.asOf === undefined ? bankedResetTip(account.limits, now) : null;
        // The verdict already carries the forecast; a banked reset adds a line only
        // when it asks for something now or before the credit expires.
        if (!tip || tip.kind === "notNeeded" || tip.kind === "atRunOut") return null;
        const spent = tip.kind === "now" && tip.out;
        const window = windows.find((candidate) =>
          candidate.members.some((member) => member.account.key === account.key),
        );
        const member = window?.members.find((candidate) => candidate.account.key === account.key);
        const text = describeBankedResetTip(
          tip,
          account.displayName ?? pool.label ?? providerLabel(pool.driver),
          now,
        );
        // Spent with days to go: the line opens the account, where the reset is redeemed.
        return spent && window && member ? (
          <Pressable
            key={`banked:${account.key}`}
            accessibilityRole="button"
            accessibilityHint="Show account details"
            onPress={() => openAccount(window, member)}
            className="min-h-11 flex-row items-center gap-2 active:opacity-60"
          >
            <SymbolView name="ticket" size={13} tintColorClassName="accent-icon" />
            <Text className="min-w-0 flex-1 text-sm text-foreground">{text}</Text>
            <SymbolView name="chevron.right" size={12} tintColorClassName="accent-icon-muted" />
          </Pressable>
        ) : (
          <View key={`banked:${account.key}`} className="flex-row items-start gap-2">
            <SymbolView name="ticket" size={13} tintColorClassName="accent-icon-muted" />
            <Text className="min-w-0 flex-1 text-xs text-foreground-muted">{text}</Text>
          </View>
        );
      })}
      {windows.map((window) => {
        const details = pool.driver === "cursor" ? cursorUsageWindowDetails(window.id) : undefined;
        const resetsIn = resetsInLabel(window, now);
        const description = details?.description ?? monthlyBudgetDetail(window);
        // A Google plan's verdict follows Gemini; the pool it shares out to Claude and GPT
        // keeps its own warning, as it is not the verdict's limit.
        const shared = borrowedPoolForecast(pool.driver, window, now);
        const sharedText = shared ? describeLimitForecast(shared, now) : null;
        return (
          <View key={`${window.kind}:${window.id}`} className="gap-1.5">
            <LimitBar
              label={details?.label ?? window.label}
              window={window}
              meta={[resetsIn, description].filter(Boolean).join(" · ") || null}
            />
            {sharedText ? (
              <Text
                className={
                  sharedText.warn
                    ? "text-xs text-warning-foreground"
                    : "text-xs text-foreground-muted"
                }
              >
                {sharedText.text}
              </Text>
            ) : null}
            {/* Sort a copy so the original account order survives. Hermes supports this form. */}
            {(soleMember ? [] : [...window.members])
              .sort((a, b) => (rank.get(a.account.key) ?? 0) - (rank.get(b.account.key) ?? 0))
              .map((member) => (
                <Pressable
                  key={member.account.key}
                  accessibilityRole="button"
                  accessibilityHint="Show account details"
                  onPress={() => openAccount(window, member)}
                  className="flex-row items-center gap-2 border-t border-border-subtle py-2 active:opacity-60"
                  style={{ minHeight: 44 }}
                >
                  <View className="min-w-0 flex-1">
                    <Text className="text-sm text-foreground">{accountName(member.account)}</Text>
                    <Text className="text-xs text-foreground-muted">
                      {[
                        member.account.plan,
                        member.account.sourceLabel,
                        formatResetsIn(member.window, now),
                        member.account.asOf === undefined
                          ? null
                          : formatAsOf(member.account.asOf, now),
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </Text>
                  </View>
                  <Text className="shrink-0 text-sm tabular-nums text-foreground-muted">
                    {usedPercentLabel(member.window)}
                  </Text>
                  <SymbolView
                    name="chevron.right"
                    size={12}
                    tintColorClassName="accent-icon-muted"
                  />
                </Pressable>
              ))}
          </View>
        );
      })}
      {ranked.flatMap((account) => {
        const balance = account.limits.balance;
        if (balance === undefined) return [];
        return [
          <View key={`balance:${account.key}`} className="gap-1">
            <View className="flex-row items-baseline gap-3">
              <Text className="min-w-0 flex-1 text-sm text-foreground">
                {balance.label ?? "Balance"}
              </Text>
              <Text className="shrink-0 text-sm font-t3-medium tabular-nums text-foreground">
                {formatUsageBalance(balance)}
              </Text>
            </View>
            {account.asOf !== undefined ? (
              <Text className="text-xs tabular-nums text-foreground-muted">
                {account.limits.refreshing ? "Refreshing · reading" : "Reading"}{" "}
                {formatAsOf(account.asOf, now)}
              </Text>
            ) : null}
          </View>,
        ];
      })}
      {soleAccountWindow && soleMember ? (
        <Pressable
          accessibilityRole="button"
          accessibilityHint="Show plan activity and account details"
          onPress={() => openAccount(soleAccountWindow, soleMember)}
          className="flex-row items-center gap-2 border-t border-border-subtle pt-3 active:opacity-60"
          style={{ minHeight: 44 }}
        >
          <View className="min-w-0 flex-1">
            <Text className="text-sm text-foreground">
              {soleMember.account.sourceKeys.length ? "Activity & account" : "Account details"}
            </Text>
            {soleMember.account.asOf === undefined ? null : (
              <Text className="text-xs text-foreground-muted">
                {formatAsOf(soleMember.account.asOf, now)}
              </Text>
            )}
          </View>
          {soleMember.account.sourceLabel ? (
            <Text className="max-w-[50%] text-right text-sm text-foreground-muted">
              {soleMember.account.sourceLabel}
            </Text>
          ) : null}
          <SymbolView name="chevron.right" size={12} tintColorClassName="accent-icon-muted" />
        </Pressable>
      ) : null}
      {pool.unread.map((account) => {
        const notice = [
          account.notice,
          account.limits.requiredApiKey
            ? `Add ${account.limits.requiredApiKey} to this provider’s environment variables in web or desktop Settings.`
            : null,
        ]
          .filter(Boolean)
          .join(" ");
        // A card that is only this plan: its header already names it, so just the notice.
        if (pool.accounts.length === 0 && pool.unread.length === 1)
          return (
            <Text key={account.key} className="pb-1 pt-2 text-sm text-foreground-muted">
              {notice}
            </Text>
          );
        const detail = [account.plan, account.sourceLabel].filter(Boolean).join(" · ");
        return (
          <View
            key={account.key}
            className="justify-center gap-0.5 border-t border-border-subtle py-2"
            style={{ minHeight: 44 }}
          >
            <Text className="text-sm text-foreground">{accountName(account)}</Text>
            {detail ? <Text className="text-xs text-foreground-muted">{detail}</Text> : null}
            <Text className="text-xs text-foreground-muted">{notice}</Text>
          </View>
        );
      })}
    </View>
  );
}

/** One storage reading in a plan card's frame: share used, trash, and when it was read. */
function StorageCard({
  storage,
  now,
}: {
  readonly storage: StorageUsageSnapshot;
  readonly now: number;
}) {
  const text = describeStorage(storage, now);
  const usedPercent = text.usedShare * 100;
  return (
    <View className="gap-4 rounded-[24px] border-continuous bg-grouped-card p-4">
      <View className="flex-row items-center gap-2">
        <SymbolView name="cloud" size={18} tintColorClassName="accent-icon-muted" />
        <Text className="min-w-0 flex-1 text-base font-t3-bold text-foreground">
          {storage.label}
        </Text>
        <Text className="shrink-0 text-xs text-foreground-muted">Storage</Text>
      </View>
      <View className="gap-1.5">
        <Text className="text-sm tabular-nums text-foreground">{text.used}</Text>
        <View
          accessible
          accessibilityRole="progressbar"
          accessibilityLabel={`${storage.label}: ${text.used}`}
          className="h-2 overflow-hidden rounded-full bg-subtle"
        >
          <View
            className="h-full rounded-full"
            style={{
              width: `${Math.max(usedPercent, storage.usedBytes > 0 ? 2 : 0)}%`,
              backgroundColor: LIMIT_TONE_COLOR[limitTone(usedPercent)],
            }}
          />
        </View>
        <Text className="text-xs tabular-nums text-foreground-muted">
          {[text.trash, text.checked].filter(Boolean).join(" · ")}
        </Text>
        {storage.error ? (
          <Text className="text-xs text-warning-foreground">
            Could not refresh: {storage.error}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

export function UsageLimitsSection({
  now,
  failedLabels,
  selectedEnvironmentIds,
  cursorPrompt,
}: {
  readonly now: number;
  readonly failedLabels: readonly string[];
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly cursorPrompt?: ReactNode;
}) {
  const navigation = useNavigation();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const selected =
    selectedEnvironmentIds === null
      ? presentations
      : new Map([...presentations].filter(([id]) => selectedEnvironmentIds.has(id)));
  const { width, onLayout, wide } = useContentWidth();
  // The hours each plan's chats and subagents ran this past week order the pools,
  // then the most urgent account in each moves its pool up. Ties keep that order.
  const pools = collectLimitPools(
    collectLimitAccounts(selected, { withNotices: true }),
    now,
    recentUseBySource(selected),
  );
  const verdicts = new Map(
    pools.flatMap((pool) =>
      [...pool.accounts, ...pool.unread].map(
        (account) => [account.key, planVerdict(account, now)] as const,
      ),
    ),
  );
  const summaries = new Map(summarizeProviderLimits(pools).map((entry) => [entry.pool.key, entry]));
  // Every plan keeps its card: with bars, a balance, or its notice.
  const cards = byUrgency(
    pools.filter(
      (pool) =>
        summaries.has(pool.key) ||
        pool.unread.length > 0 ||
        pool.accounts.some((account) => account.limits.balance !== undefined),
    ),
    (pool) =>
      Math.max(
        ...[...pool.accounts, ...pool.unread].map(
          (account) => verdicts.get(account.key)?.priority ?? Number.NEGATIVE_INFINITY,
        ),
      ),
  );
  const startsNewChats = newSessionAccountKeys(selected, now);
  const notices = collectLimitNotices(selected, now);
  // A selected machine on its first connection attempt, or connected without
  // its provider snapshot yet, may still report limits: no data and no error
  // yet. A reconnect in backoff has failed already and can retry forever.
  const awaitingProviders = [...selected.values()].some(
    (presentation) =>
      presentation.serverConfig === null &&
      (presentation.connection.phase === "connecting" ||
        presentation.connection.phase === "connected"),
  );
  const externalLinks = collectExternalUsageLinks(selected);
  const storage = collectStorage(selected);
  const cursorPromptAt =
    cards.reduce(
      (last, pool, index) =>
        pool.driver === "codex" || pool.driver === "claudeAgent" ? index : last,
      -1,
    ) + 1;
  // Cards pair up only when both columns fit every line; the prompt spans both.
  const cell = wide ? { width: Math.floor((width - COLUMN_GAP) / 2) } : undefined;
  const prompt = cursorPrompt ? <View className="w-full">{cursorPrompt}</View> : null;
  return (
    <View className="gap-6" onLayout={onLayout}>
      {notices.length > 0 || failedLabels.length > 0 ? (
        <View
          accessible
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          className="flex-row items-start gap-2 rounded-xl border border-warning-border bg-warning px-3.5 py-3"
        >
          <SymbolView
            name="exclamationmark.triangle"
            size={16}
            tintColorClassName="accent-warning-foreground"
          />
          <View className="min-w-0 flex-1 gap-0.5">
            {notices.map((notice) => (
              <Text key={notice} className="text-sm font-t3-medium text-warning-foreground">
                {notice}
              </Text>
            ))}
            {failedLabels.length > 0 ? (
              <Text className="text-sm font-t3-medium text-warning-foreground">
                {failedLabels.join(", ")} could not refresh limits. Showing the last known values.
              </Text>
            ) : null}
          </View>
        </View>
      ) : null}
      {cards.length === 0 &&
      notices.length === 0 &&
      failedLabels.length === 0 &&
      !cursorPrompt &&
      externalLinks.length === 0 ? (
        awaitingProviders ? (
          <View className="items-center py-12">
            <AppActivityIndicator colorClassName="accent-icon-muted" />
          </View>
        ) : (
          <EmptyState
            variant="plain"
            title="No limits to show"
            detail={
              presentations.size === 0
                ? "Connect a computer to see limits."
                : selected.size === 0
                  ? "Pick a computer to see limits."
                  : "None of the agents on these computers report a plan limit."
            }
            {...(selected.size > 0
              ? {
                  actionLabel: "Sign in to an agent",
                  onAction: () =>
                    navigation.navigate("SettingsSheet", {
                      screen: "SettingsContent",
                      params: { screen: "SettingsProviderAccounts", initial: false },
                    }),
                }
              : {})}
          />
        )
      ) : null}
      {cards.length > 0 || prompt || storage.length > 0 ? (
        <View className={wide ? "flex-row flex-wrap items-start gap-6" : "gap-6"}>
          {cards.map((pool, index) => (
            <Fragment key={pool.key}>
              {index === cursorPromptAt ? prompt : null}
              <View style={cell}>
                <ProviderLimitsCard
                  pool={pool}
                  limits={summaries.get(pool.key) ?? null}
                  now={now}
                  environmentIds={
                    selectedEnvironmentIds === null ? null : [...selectedEnvironmentIds]
                  }
                  startsNewChats={[...pool.accounts, ...pool.unread].some((account) =>
                    account.sourceKeys.some((key) => startsNewChats.has(key)),
                  )}
                  verdicts={verdicts}
                />
              </View>
            </Fragment>
          ))}
          {cursorPromptAt === cards.length ? prompt : null}
          {storage.map((entry) => (
            <View key={entry.label} style={cell}>
              <StorageCard storage={entry} now={now} />
            </View>
          ))}
        </View>
      ) : null}
      {externalLinks.map((link) => (
        <View key={link.url} className="gap-3 rounded-xl border border-border-subtle p-4">
          <Text className="text-base font-t3-medium text-foreground">{link.label}</Text>
          <Text className="text-xs text-foreground-muted">{link.accounts.join(", ")}</Text>
          {link.message ? (
            <Text className="text-sm text-foreground-muted">{link.message}</Text>
          ) : null}
          <Pressable
            accessibilityRole="link"
            className="min-h-11 justify-center"
            onPress={() => void Linking.openURL(link.url).catch(() => undefined)}
          >
            <Text className="text-sm font-t3-medium text-primary">Manage usage</Text>
          </Pressable>
        </View>
      ))}
    </View>
  );
}

type AccountScreenProps = StaticScreenProps<{
  accountKey: string;
  windowId: string;
  windowKind: LimitPoolWindow["kind"];
  environmentIds: readonly string[] | null;
}>;

/**
 * One account: its heading, a one-sentence verdict, its bars, then who is
 * using it. Resolve the account again so live quota and credit updates reach
 * the open screen.
 */
export function UsageLimitAccountScreen({ route }: AccountScreenProps) {
  const environmentLabels = useEnvironmentDisplayLabels();
  const insets = useSafeAreaInsets();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const { accountKey, windowId, windowKind, environmentIds } = route.params;
  const now = useVisibleMinuteClock();
  const { onLayout, wide } = useContentWidth();
  const [revealed, setRevealed] = useState(false);
  const selectedIds =
    environmentIds === null ? null : new Set(environmentIds.map((id) => EnvironmentId.make(id)));
  const selected =
    selectedIds === null
      ? presentations
      : new Map([...presentations].filter(([id]) => selectedIds.has(id)));
  const accounts = collectLimitAccounts(selected);
  const account = accounts.find((candidate) => candidate.key === accountKey);
  const credits = currentResetCredits(account?.limits.resetCredits, now);
  const activity = account ? planActivityKey(account, now) : null;
  const pool = collectLimitPools(accounts, now).find((candidate) =>
    candidate.accounts.some((member) => member.key === accountKey),
  );
  // Every window of this account in its pool's order. A reset's share of a
  // shared pool only says something new when other accounts share it.
  const bars = (pool?.windows ?? []).flatMap((poolWindow) => {
    const member = poolWindow.members.find((candidate) => candidate.account.key === accountKey);
    if (!member) return [];
    const reset =
      poolWindow.members.length > 1
        ? poolWindow.resets.find((candidate) => candidate.member.account.key === accountKey)
        : undefined;
    const label =
      pool?.driver === "cursor"
        ? (cursorUsageWindowDetails(poolWindow.id)?.label ?? poolWindow.label)
        : poolWindow.label;
    return [
      {
        key: `${poolWindow.kind}:${poolWindow.id}`,
        label,
        window: member.window,
        restores:
          reset && reset.at > now && reset.restoresPercent > 0 ? reset.restoresPercent : null,
      },
    ];
  });
  const opened = pool?.windows.some(
    (candidate) =>
      candidate.id === windowId &&
      candidate.kind === windowKind &&
      candidate.members.some((member) => member.account.key === accountKey),
  );
  if (!account || !opened) {
    return (
      <SettingsScreen title="Account">
        <ScrollView
          contentInsetAdjustmentBehavior="automatic"
          contentContainerClassName="gap-5 p-5"
          contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
        >
          <Text className="text-base text-foreground-muted">
            This account is no longer reporting limits on the selected environments.
          </Text>
        </ScrollView>
      </SettingsScreen>
    );
  }
  const verdict = planVerdict(account, now);
  const checkedAt = Date.parse(account.limits.checkedAt);
  // Update times and where the account is signed in, behind Details.
  const details = [
    Number.isFinite(checkedAt) ? `Limits checked ${formatReadTime(checkedAt, now)}` : null,
    ...bars.map(({ label, window }) =>
      window.resetsAt
        ? `${label} resets ${new Date(window.resetsAt).toLocaleString(undefined, {
            dateStyle: "medium",
            timeStyle: "short",
          })}`
        : null,
    ),
    account.environments.length
      ? `Signed in on ${account.environments
          .map(
            (environment) => environmentLabels.get(environment.environmentId) ?? environment.label,
          )
          .join(", ")}`
      : account.sourceLabel
        ? `Reported by ${account.sourceLabel}`
        : null,
  ];
  const column = wide ? "min-w-0 flex-1 gap-5" : "gap-5";
  return (
    <SettingsScreen title="Account">
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="p-5"
        contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
      >
        <View onLayout={onLayout} className={wide ? "flex-row items-start gap-5" : "gap-5"}>
          <View className={column}>
            <View className="gap-2">
              <View className="flex-row items-center gap-2">
                <ProviderIcon provider={account.driver} iconUrl={account.iconUrl} size={24} />
                <Text
                  accessibilityRole="header"
                  className="min-w-0 flex-1 text-xl font-t3-bold text-foreground"
                >
                  {account.displayName ?? providerLabel(account.driver)}
                </Text>
              </View>
              {account.plan ? (
                <Text selectable className="text-sm text-foreground-muted">
                  {account.plan}
                </Text>
              ) : null}
              {account.email ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={revealed ? "Hide account email" : "Reveal account email"}
                  onPress={() => setRevealed((value) => !value)}
                  className="min-h-[44px] justify-center"
                >
                  <Text className="text-sm text-foreground-muted">
                    {revealed ? account.email : "••••••@••••••"}
                  </Text>
                </Pressable>
              ) : null}
            </View>
            {verdict.text ? (
              <Text
                className={
                  verdict.attention
                    ? "text-base font-t3-medium text-warning-foreground"
                    : "text-base text-foreground"
                }
              >
                {verdict.text}
              </Text>
            ) : null}
            <View className="gap-4 rounded-[24px] border-continuous bg-grouped-card p-4">
              {bars.map(({ key, label, window, restores }) => (
                <LimitBar
                  key={key}
                  label={label}
                  window={window}
                  meta={
                    sentenceCase(
                      [
                        formatResetsIn(window, now),
                        restores === null ? null : `restores ${restores}% of the pool`,
                      ]
                        .filter(Boolean)
                        .join(" · "),
                    ) || null
                  }
                />
              ))}
              {/* An older reading changes what every bar means, so it stays in view. */}
              {account.asOf === undefined ? null : (
                <Text className="text-xs text-foreground-muted">
                  {account.limits.refreshing ? "Refreshing · reading" : "Reading"}{" "}
                  {formatAsOf(account.asOf, now)}
                </Text>
              )}
            </View>
            {account.redeem && credits ? (
              <View className="gap-3 rounded-[24px] border-continuous bg-grouped-card p-4">
                <Text className="text-sm font-t3-medium text-foreground">Reset credits</Text>
                <ResetCredits
                  key={account.key}
                  environmentId={account.redeem.environmentId}
                  input={account.redeem.input}
                  credits={credits}
                  now={now}
                />
              </View>
            ) : null}
          </View>
          <View className={column}>
            {activity ? (
              <PlanActivity query={activity} account={account} now={now} details={details} />
            ) : (
              <PlanDetails lines={details} />
            )}
          </View>
        </View>
      </ScrollView>
    </SettingsScreen>
  );
}
