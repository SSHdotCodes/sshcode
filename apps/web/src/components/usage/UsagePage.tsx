import { useAccountName } from "../../hooks/useAccountName";
import { usePrivacyLabel, usePrivateComputers } from "../../hooks/usePrivacyMode";
import { ChatGptUsageButton } from "../settings/ChatGptUsageButton";
import { usesChatGptSharing } from "@t3tools/shared/usageLimits";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import { useAtomValue } from "@effect/atom-react";
import {
  ProviderDriverKind,
  USAGE_CONTRACT_VERSION,
  type EnvironmentId,
  type UsageProviderKind,
} from "@t3tools/contracts";
import {
  BotIcon,
  CircleAlertIcon,
  ChevronDownIcon,
  InfoIcon,
  MonitorIcon,
  SlidersHorizontalIcon,
} from "lucide-react";
import { type CSSProperties, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import {
  cursorKeychainAccessEnvironments,
  refreshUsageLimits,
} from "@t3tools/client-runtime/state/usage";
import {
  updatingProvidersLabel,
  usageEnvironmentProgress,
  usageLoadingState,
} from "@t3tools/client-runtime/state/usage-progress";

import {
  isCompatibleUsageContractVersion,
  isModelCostUnknown,
  usageInstanceKey,
  usageModelKey,
  type DailyTotals,
  type HourlyTotals,
  type InstanceTotals,
  type MergedUsage,
  type UsageInstance,
} from "@t3tools/shared/usageMerge";

import { isElectron } from "../../env";
import { cn } from "../../lib/utils";
import { usePrimaryEnvironmentPending } from "../../state/environments";
import { environmentPresentations } from "../../state/presentation";
import { primaryServerKeybindingsAtom, serverEnvironment } from "../../state/server";
import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { isModelPickerOpen } from "../../modelPickerVisibility";
import { shortcutLabelForCommand } from "../../keybindings";
import { useUsage, type EnvironmentUsageStatus } from "../../state/usage";
import { toastCommandFailure } from "../../state/commandFailureToast";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  enumerateDays,
  enumerateHourStarts,
  formatCount,
  formatDateTimeShort,
  formatDayShort,
  formatHourShort,
  formatPercent,
  formatTokens,
  formatUsageContractMismatch,
  formatUsd,
  makeWindow,
} from "@t3tools/shared/usageFormat";
import { Button, InlineButton } from "../ui/button";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import {
  Menu,
  MenuCheckboxItem,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset } from "../ui/sidebar";
import { Skeleton } from "../ui/skeleton";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { UsageBestModels } from "./UsageBestModels";
import { UsageLimitsSection } from "./UsageLimitsPooled";
import { clearUsageLimitsFocus, useUsageLimitsFocus } from "./usageLimitsFocus";
import { UsagePriceOverrides } from "./UsagePriceOverrides";
import { UsageProviderChart } from "./UsageProviderChart";
import { SpeedPremium, UsageModelDialog } from "./UsageModelDialog";
import { UsageShareBar } from "./UsageShareBar";
import {
  costTypeSegments,
  foldSmallUsageRows,
  isMostlyUnpriced,
  modelShare,
  sortInstances,
  sortModelsByTokens,
  speedCostSegments,
  tokenTypeSegments,
} from "./usageBreakdown";
import {
  METRIC_OPTIONS,
  WINDOW_OPTIONS,
  resolveUsageShortcut,
  type UsageMetric,
} from "./usageShortcuts";
import { useEscapeToGoBack } from "../../hooks/useNavigateBack";
import { useNowMinuteValue } from "../../hooks/useNowMinute";
import { PROVIDER_ORDER, PROVIDER_PRESENTATION, providersWithUsage } from "./usageProviders";
import {
  readUsagePagePreferences,
  saveUsagePagePreferences,
  type UsagePagePreferences,
} from "./usagePagePreferences";
import { useCountUp } from "./useCountUp";

function isUsageMetric(value: string | null | undefined): value is UsageMetric {
  return METRIC_OPTIONS.some((option) => option.value === value);
}

function isUsageWindowDays(value: number): value is UsagePagePreferences["windowDays"] {
  return WINDOW_OPTIONS.some((option) => option.days === value);
}

const providerLabel = (provider: UsageProviderKind) => PROVIDER_PRESENTATION[provider].label;

// Use the same columns and row heights while the first computer answers.
const SUMMARY_GRID =
  "grid gap-5 @min-[46rem]/spending:grid-cols-[20rem_minmax(0,1fr)] @min-[46rem]/spending:gap-8";
const ACCOUNT_LIST = "flex min-w-0 flex-col divide-y divide-border/60 *:py-1.5 *:first:pt-0";
const TOTALS_GRID =
  "grid grid-cols-2 gap-x-5 gap-y-3 border-y border-border/60 py-3 @min-[42rem]/spending:grid-cols-5";

export function UsagePage() {
  const [preferences, setPreferences] = useState(readUsagePagePreferences);
  useEscapeToGoBack();
  const primaryPending = usePrimaryEnvironmentPending();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const shortcutTitle = (
    option: (typeof METRIC_OPTIONS)[number] | (typeof WINDOW_OPTIONS)[number],
  ) => {
    const shortcut = shortcutLabelForCommand(keybindings, option.command, {
      context: { usagePageOpen: true },
    });
    return shortcut ? `${option.label} (${shortcut})` : option.label;
  };
  const [windowSelection, setWindowSelection] = useState(() => ({
    days: preferences.windowDays,
    window: makeWindow(
      preferences.windowDays,
      undefined,
      preferences.windowDays === 1 ? "hour" : "day",
    ),
  }));
  const metric = preferences.metric;
  const showingLimits = metric === "limits";
  // A ring in the sidebar's status dock asks for its plan while this page shows another tab.
  const focusedLimitsPlan = useUsageLimitsFocus();
  if (focusedLimitsPlan !== null && preferences.metric !== "limits") {
    setPreferences({ ...preferences, metric: "limits" });
  }
  // Its plan may belong to a computer that is filtered out. The saved choice stays.
  if (focusedLimitsPlan && preferences.environmentIds) {
    setPreferences({ ...preferences, metric: "limits", environmentIds: null });
  }
  // So may its agent: a plan's key starts with its driver.
  const focusedDriver = focusedLimitsPlan?.split(":")[0];
  const isFocusedProvider = (provider: UsageProviderKind) =>
    String(PROVIDER_PRESENTATION[provider].driverKind) === focusedDriver;
  if (preferences.hiddenProviders?.some(isFocusedProvider)) {
    setPreferences({
      ...preferences,
      metric: "limits",
      environmentIds: null,
      hiddenProviders: preferences.hiddenProviders.filter((entry) => !isFocusedProvider(entry)),
    });
  }
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [limitsNow, setLimitsNow] = useState(() => Date.now());
  useEffect(() => {
    if (!showingLimits) return;
    const tick = () => {
      if (document.visibilityState === "visible") setLimitsNow(Date.now());
    };
    tick();
    const timer = globalThis.setInterval(tick, 60_000);
    document.addEventListener("visibilitychange", tick);
    return () => {
      globalThis.clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [showingLimits]);
  const refreshingRef = useRef(false);
  const [showSmallProviders, setShowSmallProviders] = useState(false);
  const breakdown = preferences.breakdown ?? "model";
  const [priceDialog, setPriceDialog] = useState<{ readonly model?: string } | null>(null);
  const [selectedModelKey, setSelectedModelKey] = useState<string | null>(null);
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const chosenEnvironmentIds = preferences.environmentIds ?? null;
  // Once every chosen computer is removed, the page shows the others instead of nothing.
  const chosenAreGone =
    chosenEnvironmentIds !== null &&
    chosenEnvironmentIds.length > 0 &&
    presentations.size > 0 &&
    !chosenEnvironmentIds.some((environmentId) => presentations.has(environmentId));
  const selectedEnvironmentIds = useMemo(
    () => (chosenEnvironmentIds === null || chosenAreGone ? null : new Set(chosenEnvironmentIds)),
    [chosenEnvironmentIds, chosenAreGone],
  );
  const hiddenProviders = useMemo(
    () => new Set(preferences.hiddenProviders),
    [preferences.hiddenProviders],
  );
  const { days: windowDays, window } = windowSelection;
  const isPast24Hours = windowDays === 1;
  const {
    merged: answeredUsage,
    environments: usageEnvironments,
    selectedEnvironments: selectedUsageEnvironments,
    shown,
    isPartial,
    refresh,
  } = useUsage(window, selectedEnvironmentIds, hiddenProviders);
  const environments = usePrivateComputers(usageEnvironments);
  const selectedEnvironments = usePrivateComputers(selectedUsageEnvironments);
  const accountName = useAccountName();
  const instanceLabel = ({ provider, instanceId, displayName }: UsageInstance) => {
    const name = displayName ?? instanceId;
    return name === undefined
      ? providerLabel(provider)
      : accountName(instanceId ?? name, name, PROVIDER_PRESENTATION[provider].driverKind);
  };
  // Until a new window's first answer, the previous one stays on screen, muted.
  const merged = shown?.merged ?? answeredUsage;
  const shownWindow = shown?.window ?? window;
  const shownHourly = shownWindow.resolution === "hour";
  const refreshingUsage = isRefreshing && !showingLimits;
  // Usage kept from another window is all old, so every figure stays muted.
  const showingKept = shown !== null && shown.window !== window;
  const loading = useMemo(() => {
    if (showingKept) {
      return { partial: true, everyProvider: true, providers: new Set<UsageProviderKind>() };
    }
    const state = usageLoadingState(selectedEnvironments, refreshingUsage);
    // A hidden provider still refreshing must not add its row or mute the totals.
    const providers = new Set([...state.providers].filter((p) => !hiddenProviders.has(p)));
    return {
      partial: state.everyProvider || providers.size > 0,
      everyProvider: state.everyProvider,
      providers,
    };
  }, [showingKept, refreshingUsage, selectedEnvironments, hiddenProviders]);
  const isProviderLoading = (provider: UsageProviderKind) =>
    loading.everyProvider || loading.providers.has(provider);
  // Environments yet to answer this view. Until they do, the headline is not
  // the total, so it says so rather than only dimming.
  const waitingEnvironments = showingKept
    ? []
    : selectedEnvironments.filter(
        (environment) => usageEnvironmentProgress(environment).phase === "loading",
      );
  // Partial totals already name missing computers. With only cached figures or
  // no figures at all, the wait would otherwise be invisible outside the menu.
  const disconnected = selectedEnvironments.filter(
    (entry) =>
      !entry.isConnected &&
      entry.error === null &&
      (shown === null || !waitingEnvironments.includes(entry)),
  );
  const cursorAccessEnvironments = hiddenProviders.has("cursor")
    ? []
    : cursorKeychainAccessEnvironments(selectedEnvironments);
  const sourceMessages = [
    ...new Set(
      selectedEnvironments.flatMap(
        (environment) =>
          environment.summary?.sources.flatMap((source) =>
            source.message &&
            !source.action &&
            !hiddenProviders.has(source.fingerprint.provider) &&
            (source.status === "partial" ||
              source.status === "failed" ||
              source.fingerprint.provider === "cursor")
              ? [source.message]
              : [],
          ) ?? [],
      ),
    ),
  ];
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });

  const canReadDiagnostics = selectedEnvironments.some(
    (environment) => environment.canReadDiagnostics,
  );

  const days = useMemo(
    () => enumerateDays(shownWindow.sinceDay, shownWindow.untilDay),
    [shownWindow.sinceDay, shownWindow.untilDay],
  );
  const hours = useMemo(
    () =>
      shownWindow.sinceTime === undefined || shownWindow.untilTime === undefined
        ? []
        : enumerateHourStarts(shownWindow.sinceTime, shownWindow.untilTime),
    [shownWindow.sinceTime, shownWindow.untilTime],
  );
  // Newest first: the window can run 90 periods, so the interesting end
  // belongs at the top of the table.
  const breakdownPeriods = useMemo<readonly (DailyTotals | HourlyTotals)[]>(
    () => (shownHourly ? merged.hourly : merged.daily).toReversed(),
    [shownHourly, merged.daily, merged.hourly],
  );
  const breakdownModels = useMemo(
    () =>
      breakdown === "model" && metric === "tokens"
        ? sortModelsByTokens(merged.models)
        : merged.models,
    [breakdown, merged.models, metric],
  );
  const providersWithData = useMemo(() => providersWithUsage(merged.providers), [merged.providers]);
  // A provider still refreshing keeps its row and line before its usage lands.
  const activeProviders = useMemo(
    () =>
      PROVIDER_ORDER.filter(
        (provider) => providersWithData.includes(provider) || loading.providers.has(provider),
      ),
    [loading.providers, providersWithData],
  );
  const chartLoadingProviders = useMemo(
    () =>
      new Set(
        activeProviders.filter(
          (provider) => loading.everyProvider || loading.providers.has(provider),
        ),
      ),
    [activeProviders, loading.everyProvider, loading.providers],
  );
  // One provider already is the total, so the control would only recolour that line.
  const chartSeries =
    activeProviders.length > 1 && preferences.chartSeries === "total" ? "total" : "provider";
  const selectedModel =
    selectedModelKey === null
      ? undefined
      : merged.models.find((model) => usageModelKey(model) === selectedModelKey);
  const breakdownPeak = breakdownModels.reduce(
    (peak, model) => Math.max(peak, metric === "tokens" ? model.totalTokens : model.costUsd),
    0,
  );
  const summaryRows: Array<
    | {
        readonly kind: "usage";
        readonly provider: UsageProviderKind;
        readonly totals?: InstanceTotals;
      }
    | { readonly kind: "enable"; readonly environment: EnvironmentUsageStatus }
  > = [
    ...sortInstances(merged.instances, metric === "cost" ? "cost" : "tokens").flatMap((totals) =>
      activeProviders.includes(totals.provider)
        ? [{ kind: "usage" as const, provider: totals.provider, totals }]
        : [],
    ),
    // Still being read, with nothing to rank yet.
    ...activeProviders.flatMap((provider) =>
      merged.instances.some((instance) => instance.provider === provider)
        ? []
        : [{ kind: "usage" as const, provider }],
    ),
  ];
  const cursorInsertAt =
    summaryRows.findLastIndex(
      (row) => row.kind === "usage" && (row.provider === "codex" || row.provider === "claude"),
    ) + 1;
  summaryRows.splice(
    cursorInsertAt,
    0,
    ...cursorAccessEnvironments.map((environment) => ({ kind: "enable" as const, environment })),
  );
  const modelsOf = (totals: InstanceTotals) => {
    const key = usageInstanceKey(totals);
    return merged.models.filter((model) => usageInstanceKey(model) === key);
  };
  // Without a price for any of its models, an account's cost is unknown, not zero.
  const isCostUnknown = (totals: InstanceTotals | undefined) => {
    if (totals === undefined) return false;
    const models = modelsOf(totals);
    return models.length > 0 && models.every(isModelCostUnknown);
  };
  // Long lists fold the providers under one percent behind one line, so the totals that
  // matter and the picks below stay on the first screen.
  const rowShare = (row: (typeof summaryRows)[number]) =>
    row.kind !== "usage" || row.totals === undefined
      ? null
      : metric !== "cost"
        ? row.totals.tokenShare
        : isCostUnknown(row.totals)
          ? null
          : row.totals.costShare;
  const { shown: mainRows, folded: smallRows } = foldSmallUsageRows(summaryRows, (row) =>
    row.kind === "usage" && isProviderLoading(row.provider) ? null : rowShare(row),
  );
  const smallRowsShare = smallRows.reduce((sum, row) => sum + (rowShare(row) ?? 0), 0);
  const soleUsageRow = summaryRows.filter((row) => row.kind === "usage").length === 1;

  const updatePreferences = (patch: Partial<UsagePagePreferences>) => {
    setPreferences({ ...preferences, ...patch });
    // Another tab may have saved its own choices since this page opened.
    saveUsagePagePreferences({ ...readUsagePagePreferences(), ...patch });
  };
  const selectWindow = (days: number) => {
    if (!isUsageWindowDays(days)) return;
    updatePreferences({ windowDays: days });
    setWindowSelection({
      days,
      window: makeWindow(days, undefined, days === 1 ? "hour" : "day"),
    });
  };
  // Advance an open chart only when a new bucket starts on the viewer's clock.
  const bucketStart = useNowMinuteValue((now) => {
    if (showingLimits) return 0;
    const date = new Date(now);
    return isPast24Hours ? now - date.getMinutes() * 60_000 : date.setHours(0, 0, 0, 0);
  });
  // The period ends when it was chosen. Hours later, "Past 24h" would leave out the hours since.
  const catchUpWindow = () => {
    const nextWindow = makeWindow(windowDays, undefined, isPast24Hours ? "hour" : "day");
    if (
      nextWindow.untilDay !== window.untilDay ||
      nextWindow.sinceDay !== window.sinceDay ||
      nextWindow.timeZone !== window.timeZone ||
      nextWindow.sinceTime !== window.sinceTime ||
      // On the hour exactly 24 hours still start where they did.
      (window.untilTime !== undefined && Date.parse(window.untilTime) < bucketStart)
    ) {
      setWindowSelection({ days: windowDays, window: nextWindow });
      setLimitsNow(Date.now());
    }
  };
  const onUsageVisible = useEffectEvent(() => {
    if (document.visibilityState === "visible" && !showingLimits) catchUpWindow();
  });
  const [lastBucket, setLastBucket] = useState(bucketStart);
  if (bucketStart !== lastBucket) {
    setLastBucket(bucketStart);
    if (!showingLimits && document.visibilityState === "visible") catchUpWindow();
  }
  useEffect(() => {
    document.addEventListener("visibilitychange", onUsageVisible);
    return () => document.removeEventListener("visibilitychange", onUsageVisible);
  }, []);
  const selectMetric = (nextMetric: UsageMetric) => {
    if (nextMetric === "limits") setLimitsNow(Date.now());
    else {
      // With no computer selected the plan never comes into view, and would hold this tab.
      clearUsageLimitsFocus();
      catchUpWindow();
    }
    updatePreferences({ metric: nextMetric });
  };
  const refreshLimits = async (automatic = false, afterPending = false) => {
    try {
      return await Promise.all(
        Array.from(presentations, ([environmentId, presentation]) => {
          if (selectedEnvironmentIds !== null && !selectedEnvironmentIds.has(environmentId)) return;
          if (presentation.connection.phase === "connected" && presentation.serverConfig !== null) {
            return refreshUsageLimits(
              environmentId,
              () =>
                refreshProviders({
                  environmentId,
                  input: automatic ? { limitsOnly: true } : { fresh: true, limitsOnly: true },
                }),
              automatic,
              afterPending,
            );
          }
        }),
      );
    } finally {
      setLimitsNow(Date.now());
    }
  };
  const onUsageKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (
      event.defaultPrevented ||
      event.repeat ||
      event.isComposing ||
      isCommandPaletteOpen() ||
      isModelPickerOpen()
    )
      return;

    const command = resolveUsageShortcut(event, keybindings);
    const metricOption = METRIC_OPTIONS.find((option) => option.command === command);
    const periodOption = WINDOW_OPTIONS.find((option) => option.command === command);
    if (!metricOption && !periodOption) return;

    event.preventDefault();
    event.stopPropagation();
    if (metricOption) selectMetric(metricOption.value);
    if (periodOption && !showingLimits) selectWindow(periodOption.days);
  });

  useEffect(() => {
    globalThis.window.addEventListener("keydown", onUsageKeyDown, true);
    return () => globalThis.window.removeEventListener("keydown", onUsageKeyDown, true);
  }, []);

  const refreshWindow = () => {
    if (refreshingRef.current) return;

    if (showingLimits) {
      refreshingRef.current = true;
      setIsRefreshing(true);
      void refreshLimits()
        .then((results) => {
          const failed = results.find((result) => result?._tag === "Failure");
          if (failed) toastCommandFailure(failed, "Could not refresh limits", { cutOffToo: true });
        })
        .finally(() => {
          refreshingRef.current = false;
          setIsRefreshing(false);
        });
      return;
    }
    const nextWindow = makeWindow(windowDays, undefined, isPast24Hours ? "hour" : "day");
    if (
      nextWindow.sinceDay !== window.sinceDay ||
      nextWindow.untilDay !== window.untilDay ||
      nextWindow.sinceTime !== window.sinceTime ||
      nextWindow.untilTime !== window.untilTime
    ) {
      setWindowSelection({ days: windowDays, window: nextWindow });
    }
    refreshingRef.current = true;
    setIsRefreshing(true);
    void refresh(nextWindow).finally(() => {
      refreshingRef.current = false;
      setIsRefreshing(false);
    });
  };
  const connectedLimitsEnvironments = [...presentations]
    .filter(
      ([environmentId, presentation]) =>
        presentation.connection.phase === "connected" &&
        presentation.serverConfig !== null &&
        (selectedEnvironmentIds === null || selectedEnvironmentIds.has(environmentId)),
    )
    .map(([environmentId]) => environmentId)
    .sort()
    .join(",");
  const autoRefreshLimits = useEffectEvent(() => {
    void refreshLimits(true);
  });
  useEffect(() => {
    if (showingLimits && connectedLimitsEnvironments) autoRefreshLimits();
  }, [showingLimits, connectedLimitsEnvironments]);
  const canRefresh = showingLimits
    ? connectedLimitsEnvironments !== ""
    : selectedEnvironments.some((entry) => entry.isConnected && entry.canReadDiagnostics);

  // Names the period on screen, which is the previous one until the new one answers.
  const windowLabel =
    shownHourly && shownWindow.sinceTime !== undefined && shownWindow.untilTime !== undefined
      ? `${formatDateTimeShort(shownWindow.sinceTime, shownWindow.timeZone)} to ${formatDateTimeShort(shownWindow.untilTime, shownWindow.timeZone)}`
      : `${formatDayShort(shownWindow.sinceDay)} to ${formatDayShort(shownWindow.untilDay)}`;
  const topbarContent = (
    <div className="@container/usage grid w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 py-2 xl:flex">
      <WorkspaceBreadcrumb ariaLabel="Usage breadcrumb" className="min-w-0">
        {/* The narrowest windows, or 400% zoom, have no room for the word beside the filters. */}
        <WorkspaceBreadcrumbItem className="@max-lg/usage:sr-only">
          <WorkspaceBreadcrumbText>
            <h1>Usage</h1>
          </WorkspaceBreadcrumbText>
        </WorkspaceBreadcrumbItem>
        <WorkspaceBreadcrumbSeparator className="@max-lg/usage:hidden" />
        <WorkspaceBreadcrumbItem className="min-w-7 shrink">
          <UsageEnvironmentFilter
            environments={environments}
            selectedEnvironments={selectedEnvironments}
            selectedEnvironmentIds={selectedEnvironmentIds}
            onSelectionChange={(ids) => updatePreferences({ environmentIds: ids && [...ids] })}
            showUsageStatus={!showingLimits}
            refreshing={refreshingUsage}
            isPartial={isPartial}
            duplicateSources={merged.duplicateSources}
            contractMismatches={merged.contractMismatches}
            onOpenModelPrices={() => setPriceDialog({})}
          />
        </WorkspaceBreadcrumbItem>
        <WorkspaceBreadcrumbSeparator />
        <WorkspaceBreadcrumbItem current className="min-w-7">
          <UsageProviderFilter
            hiddenProviders={hiddenProviders}
            onChange={(next) => updatePreferences({ hiddenProviders: next })}
          />
        </WorkspaceBreadcrumbItem>
      </WorkspaceBreadcrumb>
      {!showingLimits ? (
        <span className="hidden min-w-0 truncate text-xs text-muted-foreground 2xl:block">
          {windowLabel}
        </span>
      ) : null}
      <div className="ms-auto hidden min-w-0 items-center justify-end gap-2 xl:flex">
        <ToggleGroup
          aria-label="Usage metric"
          variant="segmented"
          value={[metric]}
          onValueChange={(next) => {
            const value = next[0];
            if (isUsageMetric(value)) selectMetric(value);
          }}
        >
          {METRIC_OPTIONS.map((option) => (
            <Toggle key={option.value} value={option.value} title={shortcutTitle(option)}>
              {option.label}
            </Toggle>
          ))}
        </ToggleGroup>
        {/* The period does not apply to Limits, so it is hidden there but
            keeps its space; unmounting it shifted the metric toggle ~300px. */}
        <div className={cn(showingLimits && "invisible")}>
          <ToggleGroup
            aria-label="Usage period"
            variant="segmented"
            value={showingLimits ? [] : [String(windowDays)]}
            disabled={showingLimits}
            onValueChange={(next) => {
              const value = next[0];
              if (value) selectWindow(Number(value));
            }}
          >
            {WINDOW_OPTIONS.map((option) => (
              <Toggle key={option.days} value={String(option.days)} title={shortcutTitle(option)}>
                {option.label}
              </Toggle>
            ))}
          </ToggleGroup>
        </div>
        <Button
          onClick={refreshWindow}
          aria-label={showingLimits ? "Refresh limits" : "Refresh usage"}
          aria-busy={isRefreshing}
          disabled={isRefreshing || !canRefresh}
          size="icon-sm"
          variant="ghost"
        >
          <RefreshIcon size="sm" refreshing={isRefreshing} />
        </Button>
      </div>
      <div className="ms-auto flex min-w-0 items-center justify-end gap-1 xl:hidden">
        <Select
          value={metric}
          onValueChange={(value) => {
            if (isUsageMetric(value)) selectMetric(value);
          }}
        >
          <SelectTrigger
            aria-label="Usage metric"
            size="compact"
            variant="ghost"
            className="w-auto min-w-0"
          >
            <SelectValue>
              {METRIC_OPTIONS.find((option) => option.value === metric)?.label}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {METRIC_OPTIONS.map((option) => (
              <SelectItem key={option.value} value={option.value} title={shortcutTitle(option)}>
                {option.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        <Select
          value={String(windowDays)}
          disabled={showingLimits}
          onValueChange={(value) => selectWindow(Number(value))}
        >
          <SelectTrigger
            aria-label="Usage period"
            size="compact"
            variant="ghost"
            className={cn("w-auto min-w-0", showingLimits && "invisible max-sm:hidden")}
          >
            <SelectValue>
              {WINDOW_OPTIONS.find((option) => option.days === windowDays)?.label}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {WINDOW_OPTIONS.map((option) => (
              <SelectItem
                key={option.days}
                value={String(option.days)}
                title={shortcutTitle(option)}
              >
                {option.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        <Button
          onClick={refreshWindow}
          aria-label={showingLimits ? "Refresh limits" : "Refresh usage"}
          aria-busy={isRefreshing}
          disabled={isRefreshing || !canRefresh}
          size="icon-sm"
          variant="ghost"
        >
          <RefreshIcon size="sm" refreshing={isRefreshing} />
        </Button>
      </div>
    </div>
  );

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none isolate">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background text-foreground">
        <WorkspacePageHeader electron={isElectron}>{topbarContent}</WorkspacePageHeader>

        <ScrollArea className="min-h-0 flex-1">
          <WorkspacePageContainer
            width="wide"
            className={showingLimits ? "max-w-[88rem]" : "@container/spending pt-4"}
          >
            {!showingLimits && disconnected.length > 0 ? (
              <p role="status" className="text-sm wrap-anywhere text-muted-foreground">
                Waiting for{" "}
                {disconnected.length === 1
                  ? disconnected[0]!.label
                  : `${disconnected.length} computers`}{" "}
                to connect.
                {showingKept ? ` Showing ${windowLabel}.` : null}
              </p>
            ) : null}
            {environments.length === 0 && primaryPending ? null : selectedEnvironments.length ===
              0 ? (
              <p className="text-sm text-muted-foreground">
                {environments.length === 0
                  ? `Connect a computer to see ${showingLimits ? "limits" : "usage"}.`
                  : `Select a computer to see ${showingLimits ? "limits" : "usage"}.`}
              </p>
            ) : showingLimits ? (
              <div className="flex flex-col gap-8">
                <UsageLimitsSection
                  selectedEnvironmentIds={selectedEnvironmentIds}
                  hiddenProviders={hiddenProviders}
                  now={limitsNow}
                  cursorPrompt={
                    cursorAccessEnvironments.length > 0 ? (
                      <CursorEnableLimits
                        environments={cursorAccessEnvironments}
                        onEnabled={() => {
                          void refresh();
                          void refreshLimits(false, true);
                        }}
                      />
                    ) : null
                  }
                />
                {canReadDiagnostics ? (
                  <UsageBestModels
                    selectedEnvironmentIds={selectedEnvironmentIds}
                    hiddenProviders={hiddenProviders}
                    now={limitsNow}
                  />
                ) : null}
              </div>
            ) : shown === null ? (
              <UsageSkeleton />
            ) : !canReadDiagnostics ? (
              <div className="space-y-2 py-12 text-center text-sm text-muted-foreground">
                {selectedEnvironments.map((environment) => (
                  <p key={environment.environmentId}>
                    {selectedEnvironments.length > 1 ? `${environment.label}: ` : null}
                    {environment.error}
                  </p>
                ))}
              </div>
            ) : (
              <div aria-busy={loading.partial} className="flex flex-col gap-6">
                {sourceMessages.map((message) => (
                  <p key={message} className="text-sm wrap-anywhere text-muted-foreground">
                    {message}
                  </p>
                ))}
                <section className={SUMMARY_GRID}>
                  <div className={ACCOUNT_LIST}>
                    <div className="flex flex-col gap-1">
                      <span
                        className={cn(
                          "text-4xl font-semibold wrap-anywhere text-foreground tabular-nums",
                          figureClass(loading.partial),
                        )}
                      >
                        {metric === "cost" &&
                        merged.models.length > 0 &&
                        merged.models.every(isModelCostUnknown) ? (
                          "Unpriced"
                        ) : (
                          <CountedFigure
                            // Only animate updates to the same total. A token count must
                            // never be the starting dollar amount when switching to Cost.
                            key={JSON.stringify([
                              metric,
                              shownWindow,
                              chosenAreGone ? null : chosenEnvironmentIds,
                              preferences.hiddenProviders,
                            ])}
                            value={metric === "cost" ? merged.costUsd : merged.totalTokens}
                            format={metric === "cost" ? formatUsd : formatTokens}
                          />
                        )}
                      </span>
                      <span className="inline-flex items-center gap-1 text-xs wrap-anywhere text-muted-foreground">
                        <span>
                          <span className={figureClass(loading.partial)}>
                            {formatCount(merged.sessions)}{" "}
                            {merged.sessions === 1 ? "session" : "sessions"}
                          </span>
                          {waitingEnvironments.length > 0 ? (
                            // Delayed like the dimming, so a quick answer never flashes it.
                            <span
                              className="usage-rise"
                              style={{ "--usage-rise-index": 3 } as CSSProperties}
                            >
                              {" · partial, waiting for "}
                              {waitingEnvironments.length === 1
                                ? waitingEnvironments[0]!.label
                                : `${waitingEnvironments.length} computers`}
                            </span>
                          ) : null}
                          {metric === "cost" && " · API estimate"}
                        </span>
                        {metric === "cost" && merged.costQuality.unpricedShare > 0 && (
                          <Popover>
                            <PopoverTrigger
                              openOnHover
                              render={<InlineButton icon tone="muted" />}
                              aria-label="Unpriced usage details"
                            >
                              <InfoIcon className="size-3" aria-hidden />
                            </PopoverTrigger>
                            <PopoverPopup side="top" tooltipStyle>
                              API estimate excludes{" "}
                              {formatPercent(merged.costQuality.unpricedShare)} unpriced records.
                            </PopoverPopup>
                          </Popover>
                        )}
                      </span>
                    </div>

                    {!hiddenProviders.has("codex") &&
                    [...presentations].some(
                      ([id, presentation]) =>
                        (selectedEnvironmentIds === null || selectedEnvironmentIds.has(id)) &&
                        presentation.serverConfig?.providers.some(usesChatGptSharing),
                    ) ? (
                      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                        <span>ChatGPT shared usage</span>
                        <ChatGptUsageButton size="xs" />
                      </div>
                    ) : null}

                    {[...mainRows, ...(showSmallProviders ? smallRows : [])].map(
                      (row, rowIndex) => {
                        if (row.kind === "enable") {
                          return (
                            <CursorEnableRow
                              key={`enable:${row.environment.environmentId}`}
                              environmentId={row.environment.environmentId}
                              label={row.environment.label}
                              showEnvironment={selectedEnvironments.length > 1}
                              onEnabled={() => {
                                void refresh();
                                void refreshLimits(false, true);
                              }}
                            />
                          );
                        }
                        const provider = row.provider;
                        const totals = row.totals;
                        const label = totals ? instanceLabel(totals) : providerLabel(provider);
                        const share =
                          metric === "cost" ? (totals?.costShare ?? 0) : (totals?.tokenShare ?? 0);
                        const costUnknown = isCostUnknown(totals);
                        const cost = costUnknown ? "Unpriced" : formatUsd(totals?.costUsd ?? 0);
                        // A few priced requests among many would read as the whole cost.
                        const mostlyUnpriced =
                          totals !== undefined &&
                          !costUnknown &&
                          isMostlyUnpriced(modelsOf(totals));
                        const providerSessions = totals?.sessions ?? 0;
                        const sessionLabel = `${formatCount(providerSessions)} ${
                          providerSessions === 1 ? "session" : "sessions"
                        }`;
                        const providerLoading = isProviderLoading(provider);
                        const awaitingData =
                          providerLoading && !providersWithData.includes(provider);
                        return (
                          <div
                            key={usageInstanceKey(totals ?? { provider })}
                            className="usage-rise grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-2"
                            style={{ "--usage-rise-index": rowIndex + 1 } as CSSProperties}
                          >
                            <span className="flex min-w-0 items-center gap-2 text-sm text-foreground">
                              <span
                                aria-hidden
                                className="size-2 shrink-0 rounded-full"
                                style={{
                                  backgroundColor: PROVIDER_PRESENTATION[provider].color,
                                }}
                              />
                              <ProviderMark provider={provider} className="size-4" />
                              <span className="min-w-0 wrap-anywhere">{label}</span>
                            </span>
                            <span
                              className={cn(
                                "col-start-2 row-start-2 text-right text-xs text-muted-foreground tabular-nums",
                                figureClass(providerLoading),
                                awaitingData && "invisible",
                              )}
                            >
                              {sessionLabel}
                            </span>
                            <span
                              className={cn(
                                "col-start-2 row-start-1 text-right text-sm font-medium text-foreground tabular-nums",
                                figureClass(providerLoading),
                              )}
                            >
                              {awaitingData
                                ? "—"
                                : metric === "cost"
                                  ? cost
                                  : formatTokens(totals?.totalTokens ?? 0)}
                            </span>
                            {/* Kept while awaiting data so the row does not grow when it lands. */}
                            <span
                              className={cn(
                                "pl-10 text-xs text-muted-foreground tabular-nums",
                                figureClass(providerLoading),
                                awaitingData && "invisible",
                              )}
                            >
                              {/* A lone provider skips its share: it is the whole total. */}
                              {!soleUsageRow && !(metric === "cost" && costUnknown)
                                ? `${formatPercent(share)} of ${metric === "cost" ? "cost" : "tokens"} · `
                                : null}
                              {metric === "cost"
                                ? `${formatTokens(totals?.totalTokens ?? 0)} tokens${mostlyUnpriced ? ", mostly unpriced" : ""}`
                                : mostlyUnpriced
                                  ? "mostly unpriced"
                                  : cost}
                            </span>
                          </div>
                        );
                      },
                    )}
                    {smallRows.length > 0 ? (
                      <button
                        type="button"
                        aria-expanded={showSmallProviders}
                        onClick={() => setShowSmallProviders((shown) => !shown)}
                        className="flex items-center justify-between gap-4 rounded-sm text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                      >
                        <span className="flex items-center gap-1.5">
                          <ChevronDownIcon
                            aria-hidden
                            className={cn(
                              "size-3 transition-transform",
                              !showSmallProviders && "-rotate-90",
                            )}
                          />
                          {showSmallProviders ? "Hide" : smallRows.length} smaller{" "}
                          {smallRows.length === 1 ? "provider" : "providers"}
                        </span>
                        <span className="tabular-nums">
                          {formatPercent(smallRowsShare)} of {metric === "cost" ? "cost" : "tokens"}
                        </span>
                      </button>
                    ) : null}
                  </div>

                  <div className="flex min-w-0 flex-col gap-3">
                    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
                      <h2 className="text-sm font-medium text-foreground">
                        {shownHourly ? "Hourly" : "Daily"}{" "}
                        {metric === "tokens" ? "processed tokens" : "cost"}
                      </h2>
                      {activeProviders.length > 1 ? (
                        <ToggleGroup
                          aria-label="Usage chart series"
                          variant="segmented"
                          value={[chartSeries]}
                          onValueChange={(next) => {
                            const value = next[0];
                            if (value === "provider" || value === "total") {
                              updatePreferences({ chartSeries: value });
                            }
                          }}
                        >
                          <Toggle value="provider">By provider</Toggle>
                          <Toggle value="total">Total</Toggle>
                        </ToggleGroup>
                      ) : null}
                    </div>
                    <UsageProviderChart
                      providers={activeProviders}
                      loadingProviders={chartLoadingProviders}
                      days={days}
                      daily={merged.daily}
                      hours={hours}
                      hourly={merged.hourly}
                      metric={metric}
                      series={chartSeries}
                      referenceTime={shownWindow.untilTime}
                      resolution={shownHourly ? "hour" : "day"}
                      timeZone={shownWindow.timeZone}
                    />
                  </div>
                </section>

                <UsageBestModels
                  selectedEnvironmentIds={selectedEnvironmentIds}
                  hiddenProviders={hiddenProviders}
                  now={limitsNow}
                />

                <section className="flex flex-col gap-2.5">
                  <h2 className="text-sm font-medium text-foreground">Totals</h2>
                  <div className={TOTALS_GRID}>
                    <Metric
                      loading={loading.partial}
                      label="Processed tokens"
                      value={formatTokens(merged.totalTokens)}
                    />
                    <Metric
                      loading={loading.partial}
                      label="Cached input"
                      value={formatTokens(merged.cachedInputTokens)}
                    />
                    <Metric
                      loading={loading.partial}
                      label="Uncached input"
                      value={formatTokens(merged.uncachedInputTokens)}
                    />
                    <Metric
                      loading={loading.partial}
                      label="Output"
                      value={formatTokens(merged.outputTokens)}
                    />
                    <Metric
                      loading={loading.partial}
                      label="Cache savings"
                      value={formatUsd(merged.costQuality.cacheSavingsUsd)}
                    />
                  </div>
                </section>

                {merged.totalTokens > 0 ? (
                  <section
                    className={cn(
                      "grid gap-x-12 gap-y-8 empty:hidden lg:grid-cols-2",
                      figureClass(loading.partial),
                    )}
                  >
                    {metric === "tokens" ? (
                      <UsageShareBar
                        label="Tokens by type"
                        segments={tokenTypeSegments(merged)}
                        format={formatTokens}
                      />
                    ) : (
                      <>
                        <UsageShareBar
                          label="Cost by type"
                          segments={costTypeSegments(merged.categoryCost)}
                          format={formatUsd}
                        />
                        {merged.speedCost.fast + merged.speedCost.ultrafast > 0 ? (
                          <UsageShareBar
                            label="Cost by speed"
                            segments={speedCostSegments(merged.speedCost)}
                            format={formatUsd}
                            aside={<SpeedPremium premiumUsd={merged.speedCost.premium} />}
                          />
                        ) : null}
                      </>
                    )}
                  </section>
                ) : null}

                <section className="flex flex-col gap-3">
                  <div className="flex items-center justify-between gap-3">
                    <h2 className="text-sm font-medium text-foreground">Breakdown</h2>
                    <ToggleGroup
                      aria-label="Usage breakdown"
                      variant="segmented"
                      value={[breakdown]}
                      onValueChange={(next) => {
                        const value = next[0];
                        if (value === "model" || value === "time")
                          updatePreferences({ breakdown: value });
                      }}
                    >
                      {(
                        [
                          { value: "model", label: "Model" },
                          { value: "time", label: shownHourly ? "Hour" : "Day" },
                        ] as const
                      ).map((option) => (
                        <Toggle key={option.value} value={option.value}>
                          {option.label}
                        </Toggle>
                      ))}
                    </ToggleGroup>
                  </div>

                  {breakdown === "model" ? (
                    <div className="overflow-x-auto border-y border-border/60">
                      <table className="w-full text-sm">
                        <thead>
                          <tr className="border-b border-border/60 bg-muted/20 text-right text-xs text-muted-foreground">
                            <th className="py-2.5 pl-4 pr-3 text-left font-normal">#</th>
                            <th className="w-full py-2.5 text-left font-normal">Model</th>
                            <th className="py-2.5 pl-3 font-normal sm:pl-6">Cost</th>
                            <th className="hidden py-2.5 pl-3 font-normal sm:pl-6 sm:table-cell">
                              Share
                            </th>
                            <th className="py-2.5 pl-3 pr-3 sm:pl-6 sm:pr-4 font-normal">Tokens</th>
                          </tr>
                        </thead>
                        <tbody>
                          {breakdownModels.length === 0 ? (
                            <tr>
                              <td
                                colSpan={5}
                                className="px-4 py-10 text-center text-xs text-muted-foreground"
                              >
                                No activity in this window.
                              </td>
                            </tr>
                          ) : (
                            breakdownModels.map((model, index) => {
                              const key = usageModelKey(model);
                              const value = metric === "tokens" ? model.totalTokens : model.costUsd;
                              const share = modelShare(
                                model,
                                metric === "tokens" ? "tokens" : "cost",
                              );
                              const rowFigures = figureClass(isProviderLoading(model.provider));
                              return (
                                <tr
                                  key={key}
                                  className="relative border-b border-border/50 text-right whitespace-nowrap text-muted-foreground tabular-nums transition-colors duration-100 last:border-b-0 hover:bg-muted/45 has-focus-visible:bg-muted/45"
                                >
                                  <td className="py-2.5 pl-4 pr-3 text-left text-xs">
                                    {index + 1}
                                  </td>
                                  <td className="py-2.5 text-left wrap-anywhere whitespace-normal">
                                    {/* The button's overlay makes the whole row open the model. */}
                                    <button
                                      type="button"
                                      onClick={() => setSelectedModelKey(key)}
                                      className="flex min-w-0 items-center gap-2 text-left text-foreground outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring"
                                    >
                                      <ProviderMark
                                        model={model.model}
                                        provider={model.provider}
                                        className="size-3.5"
                                      />
                                      {model.model}
                                    </button>
                                    {model.instanceId !== undefined ? (
                                      <span className="text-xs text-muted-foreground">
                                        {instanceLabel(model)}
                                      </span>
                                    ) : null}
                                    <div
                                      aria-hidden
                                      className={cn("mt-1.5 h-0.5 max-w-48", rowFigures)}
                                    >
                                      <div
                                        className="h-full rounded-full"
                                        style={{
                                          // A short minimum keeps tiny shares a dash, not a dot.
                                          width:
                                            value > 0 && breakdownPeak > 0
                                              ? `max(0.5rem, ${(value / breakdownPeak) * 100}%)`
                                              : 0,
                                          backgroundColor:
                                            PROVIDER_PRESENTATION[model.provider].color,
                                        }}
                                      />
                                    </div>
                                  </td>
                                  <td
                                    className={cn(
                                      "py-2.5 pl-3 text-foreground sm:pl-6",
                                      rowFigures,
                                    )}
                                  >
                                    {isModelCostUnknown(model) ? (
                                      <span className="text-muted-foreground">Unpriced</span>
                                    ) : (
                                      formatUsd(model.costUsd)
                                    )}
                                  </td>
                                  <td
                                    className={cn("hidden py-2.5 pl-6 sm:table-cell", rowFigures)}
                                  >
                                    {share === null ? (
                                      <span role="img" aria-label="No share">
                                        –
                                      </span>
                                    ) : (
                                      formatPercent(share)
                                    )}
                                  </td>
                                  <td
                                    className={cn("py-2.5 pl-3 pr-3 sm:pl-6 sm:pr-4", rowFigures)}
                                  >
                                    {formatTokens(model.totalTokens)}
                                  </td>
                                </tr>
                              );
                            })
                          )}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <div className="overflow-x-auto border-y border-border/60">
                      <table className="w-full text-xs whitespace-nowrap sm:text-sm">
                        <thead>
                          <tr className="border-b border-border/60 bg-muted/20 text-left text-xs text-muted-foreground">
                            <th className="sticky left-0 sm:w-2/5 bg-background py-2.5 pl-2 sm:pr-2 font-normal sm:pl-4">
                              {shownHourly ? "Hour" : "Day"}
                            </th>
                            {activeProviders.map((provider) => (
                              <th
                                key={provider}
                                className="py-2.5 pl-2 text-right whitespace-normal sm:pl-3 font-normal"
                              >
                                {PROVIDER_PRESENTATION[provider].label}
                              </th>
                            ))}
                            <th className="py-2.5 pl-2 text-right whitespace-normal sm:pl-3 font-normal">
                              Total
                            </th>
                            <th className="py-2.5 px-2 text-right sm:pr-4 sm:pl-3 font-normal">
                              Tokens
                            </th>
                          </tr>
                        </thead>
                        <tbody>
                          {breakdownPeriods.length === 0 ? (
                            <tr>
                              <td
                                colSpan={activeProviders.length + 3}
                                className="px-4 py-10 text-center text-xs text-muted-foreground"
                              >
                                No activity in this window.
                              </td>
                            </tr>
                          ) : (
                            breakdownPeriods.map((period) => (
                              <tr
                                key={"hourStart" in period ? period.hourStart : period.day}
                                className="border-b border-border/50 transition-colors duration-100 last:border-b-0 hover:bg-muted/45"
                              >
                                <td className="sticky left-0 bg-background py-2.5 pl-2 sm:pr-2 text-foreground sm:pl-4">
                                  {"hourStart" in period
                                    ? formatHourShort(period.hourStart, shownWindow.timeZone)
                                    : formatDayShort(period.day)}
                                </td>
                                {activeProviders.map((provider) => (
                                  <td
                                    key={provider}
                                    className={cn(
                                      "py-2.5 pl-2 text-right sm:pl-3 text-muted-foreground tabular-nums",
                                      figureClass(isProviderLoading(provider)),
                                    )}
                                  >
                                    {formatPeriodCost(
                                      period.byProvider.get(provider) ?? {
                                        costUsd: 0,
                                        records: 0,
                                        unpricedRecords: 0,
                                      },
                                    )}
                                  </td>
                                ))}
                                <td
                                  className={cn(
                                    "py-2.5 pl-2 text-right sm:pl-3 text-foreground tabular-nums",
                                    figureClass(loading.partial),
                                  )}
                                >
                                  {formatPeriodCost(period)}
                                </td>
                                <td
                                  className={cn(
                                    "py-2.5 px-2 text-right sm:pr-4 sm:pl-3 text-muted-foreground tabular-nums",
                                    figureClass(loading.partial),
                                  )}
                                >
                                  {formatTokens(period.totalTokens)}
                                </td>
                              </tr>
                            ))
                          )}
                        </tbody>
                      </table>
                    </div>
                  )}
                </section>
              </div>
            )}
          </WorkspacePageContainer>
        </ScrollArea>
      </div>
      {selectedModel !== undefined && !showingLimits ? (
        <UsageModelDialog
          model={selectedModel}
          accountLabel={instanceLabel(selectedModel)}
          environments={selectedEnvironments}
          metric={metric === "tokens" ? "tokens" : "cost"}
          chartWindow={{
            days,
            hours,
            resolution: shownHourly ? "hour" : "day",
            timeZone: shownWindow.timeZone,
            referenceTime: shownWindow.untilTime,
          }}
          onSetPrice={() => {
            setSelectedModelKey(null);
            setPriceDialog({ model: selectedModel.model });
          }}
          onClose={() => setSelectedModelKey(null)}
        />
      ) : null}
      {priceDialog ? (
        <UsagePriceOverrides
          usage={environments}
          initialSelectedEnvironmentIds={selectedEnvironmentIds}
          initialModel={priceDialog.model}
          onOpenChange={(open) => {
            if (!open) setPriceDialog(null);
          }}
        />
      ) : null}
    </SidebarInset>
  );
}

const CURSOR_KEYCHAIN_COPY = "Requires access to your Cursor login in macOS Keychain.";

function CursorEnableButton({
  environmentId,
  label,
  onEnabled,
  tooltip,
  buttonText = "Enable",
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly onEnabled: () => void;
  readonly tooltip: boolean;
  readonly buttonText?: string;
}) {
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "enable Cursor account usage",
  });
  const [pending, setPending] = useState(false);
  const enable = async () => {
    setPending(true);
    try {
      const result = await updateSettings({
        environmentId,
        input: { patch: { cursorKeychainUsageEnabled: true } },
      });
      if (result._tag === "Success") onEnabled();
    } finally {
      setPending(false);
    }
  };
  const button = tooltip ? (
    <InlineButton
      disabled={pending}
      aria-busy={pending}
      aria-label={`Enable Cursor usage from ${label}`}
      onClick={() => void enable()}
    >
      {buttonText}
    </InlineButton>
  ) : (
    <Button
      size="sm"
      variant="outline"
      disabled={pending}
      aria-busy={pending}
      aria-label={`Enable Cursor usage from ${label}`}
      onClick={() => void enable()}
    >
      {buttonText}
    </Button>
  );
  if (!tooltip) return button;
  return (
    <Tooltip>
      <TooltipTrigger render={button} />
      <TooltipPopup>{CURSOR_KEYCHAIN_COPY}</TooltipPopup>
    </Tooltip>
  );
}

function CursorEnableRow({
  environmentId,
  label,
  showEnvironment,
  onEnabled,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly showEnvironment: boolean;
  readonly onEnabled: () => void;
}) {
  return (
    <div className="flex min-w-0 items-baseline justify-between gap-4 text-sm">
      <span className="flex min-w-0 items-center gap-2 text-sm text-foreground">
        <span
          aria-hidden
          className="size-2 shrink-0 rounded-full"
          style={{ backgroundColor: PROVIDER_PRESENTATION.cursor.color }}
        />
        <ProviderMark provider="cursor" className="size-4" />
        <span className="truncate">Cursor{showEnvironment ? ` · ${label}` : ""}</span>
      </span>
      <CursorEnableButton
        environmentId={environmentId}
        label={label}
        onEnabled={onEnabled}
        tooltip
      />
    </div>
  );
}

function CursorEnableLimits({
  environments,
  onEnabled,
}: {
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly onEnabled: () => void;
}) {
  return (
    <section className="flex flex-col gap-3">
      <h2 className="flex items-center gap-2 text-sm font-medium text-foreground">
        <ProviderInstanceIcon
          driverKind={ProviderDriverKind.make("cursor")}
          displayName="Cursor"
          indicatorBackground="var(--background)"
          className="size-5"
          iconClassName="size-4 text-foreground/80"
        />
        Cursor
      </h2>
      <div className="flex flex-col items-start gap-3 rounded-lg border border-border/60 p-4">
        <p className="text-xs text-muted-foreground">{CURSOR_KEYCHAIN_COPY}</p>
        <div className="flex flex-wrap gap-2">
          {environments.map((environment) => (
            <CursorEnableButton
              key={environment.environmentId}
              environmentId={environment.environmentId}
              label={environment.label}
              buttonText={environments.length > 1 ? `Enable on ${environment.label}` : "Enable"}
              onEnabled={onEnabled}
              tooltip={false}
            />
          ))}
        </div>
      </div>
    </section>
  );
}

/** Brand mark for the harness a row belongs to. */
function ProviderMark({
  model,
  provider,
  className,
}: {
  readonly provider: UsageProviderKind;
  readonly model?: string;
  readonly className: string;
}) {
  const presentation = PROVIDER_PRESENTATION[provider];
  return (
    <ProviderInstanceIcon
      model={model}
      driverKind={presentation.driverKind}
      acpRegistryAgentId={presentation.acpRegistryAgentId}
      displayName={presentation.label}
      iconClassName={className}
    />
  );
}

/** The headline eases to updated totals as more computers answer. */
function CountedFigure({
  value,
  format,
}: {
  readonly value: number;
  readonly format: (value: number) => string;
}) {
  return <>{format(useCountUp(value))}</>;
}

/** Mutes a figure that is still coming in. The delay keeps a quick answer from flashing. */
function figureClass(loading: boolean) {
  return cn("transition-opacity", loading && "opacity-70 delay-150");
}

function periodCostUnknown(cell: { readonly records?: number; readonly unpricedRecords?: number }) {
  return (cell.records ?? 0) > 0 && (cell.unpricedRecords ?? 0) >= (cell.records ?? 0);
}

function formatPeriodCost(cell: {
  readonly costUsd: number;
  readonly records?: number;
  readonly unpricedRecords?: number;
}) {
  return periodCostUnknown(cell) ? "–" : formatUsd(cell.costUsd);
}

function Metric({
  label,
  value,
  loading,
}: {
  readonly label: string;
  readonly value: string;
  readonly loading: boolean;
}) {
  return (
    <div className="flex min-w-0 flex-col justify-between gap-0.5">
      <span className="text-xs text-muted-foreground">{label}</span>
      <span
        className={cn("text-base font-medium text-foreground tabular-nums", figureClass(loading))}
      >
        {value}
      </span>
    </div>
  );
}

/**
 * Explains failed or incompatible environments and deduplicated transcripts.
 * Shown inside the environment filter so arriving results do not move the page.
 */
function UsageCoverageNotice({
  environments,
  duplicateSources,
  contractMismatches,
}: {
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly duplicateSources: readonly string[];
  readonly contractMismatches: MergedUsage["contractMismatches"];
}) {
  const privateLabel = usePrivacyLabel();
  const failed = environments.filter((environment) => environment.error !== null);
  const mismatchByEnvironment = new Map(
    contractMismatches.map((mismatch) => [mismatch.environmentId, mismatch]),
  );
  const incompatible = environments.flatMap((environment) => {
    const mismatch = mismatchByEnvironment.get(environment.environmentId);
    return mismatch === undefined ? [] : [{ environment, mismatch }];
  });
  if (failed.length === 0 && incompatible.length === 0 && duplicateSources.length === 0) {
    return null;
  }

  return (
    <div className="flex flex-col gap-1 border-t border-border px-2 py-2 text-xs text-muted-foreground">
      {failed.map((environment) => (
        <span key={environment.environmentId}>
          {environment.label}: {environment.error}
        </span>
      ))}
      {incompatible.map(({ environment, mismatch }) => (
        <span key={environment.environmentId}>
          {formatUsageContractMismatch(environment.label, mismatch)}
        </span>
      ))}
      {duplicateSources.length > 0 ? (
        <span>
          Counted once across computers sharing a transcript directory:{" "}
          {duplicateSources.map((source) => privateLabel("Folder", source, source)).join(", ")}
        </span>
      ) : null}
    </div>
  );
}

/** Environment selection, with each environment's scan status in the menu. */
function UsageEnvironmentFilter({
  environments,
  selectedEnvironments,
  selectedEnvironmentIds,
  onSelectionChange,
  showUsageStatus,
  refreshing,
  isPartial,
  duplicateSources,
  contractMismatches,
  onOpenModelPrices,
}: {
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly selectedEnvironments: readonly EnvironmentUsageStatus[];
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly onSelectionChange: (ids: ReadonlySet<EnvironmentId> | null) => void;
  readonly showUsageStatus: boolean;
  readonly refreshing: boolean;
  readonly isPartial: boolean;
  readonly duplicateSources: readonly string[];
  readonly contractMismatches: MergedUsage["contractMismatches"];
  readonly onOpenModelPrices: () => void;
}) {
  const allSelected = selectedEnvironmentIds === null;
  const label = allSelected
    ? "All computers"
    : selectedEnvironments.length === 1
      ? selectedEnvironments[0]!.label
      : `${selectedEnvironments.length} computers`;
  const hasIssue =
    selectedEnvironments.some((environment) => environment.error !== null) ||
    contractMismatches.length > 0;

  return (
    <Menu>
      <MenuTrigger render={<InlineButton />} className="group/usage-environment min-w-0 max-w-full">
        <WorkspaceBreadcrumbText className="@max-lg/usage:sr-only">{label}</WorkspaceBreadcrumbText>
        <span aria-hidden className="inline-flex items-center gap-1 @lg/usage:hidden">
          <MonitorIcon className="size-4" />
          <span className="hidden @xs/usage:inline">
            {allSelected ? "All" : selectedEnvironments.length}
          </span>
        </span>
        <span className="flex size-3.5 shrink-0 items-center justify-center text-muted-foreground">
          {showUsageStatus && hasIssue ? (
            <CircleAlertIcon
              className="size-3.5 text-warning-foreground"
              aria-label="Some computers could not report usage"
            />
          ) : (
            <ChevronDownIcon
              className="size-3.5 opacity-40 transition-opacity group-hover/usage-environment:opacity-100 group-focus-visible/usage-environment:opacity-100 group-data-popup-open/usage-environment:opacity-100"
              aria-hidden
            />
          )}
        </span>
      </MenuTrigger>
      <MenuPopup align="start">
        <MenuCheckboxItem
          checked={allSelected}
          closeOnClick={false}
          onCheckedChange={(checked) => onSelectionChange(checked ? null : new Set())}
        >
          All computers
        </MenuCheckboxItem>
        <MenuSeparator />
        {environments.map((environment) => {
          const checked =
            selectedEnvironmentIds === null ||
            selectedEnvironmentIds.has(environment.environmentId);
          const progress = usageEnvironmentProgress(environment, refreshing);
          const status =
            environment.error !== null
              ? "Unavailable"
              : environment.summary !== null &&
                  !isCompatibleUsageContractVersion(
                    environment.summary.contractVersion,
                    USAGE_CONTRACT_VERSION,
                  )
                ? "Update required"
                : !environment.isConnected
                  ? "Connecting…"
                  : progress.phase === "loading"
                    ? "Scanning…"
                    : progress.phase === "stale"
                      ? "Refreshing…"
                      : progress.phase === "partway"
                        ? updatingProvidersLabel(progress.providers, providerLabel)
                        : "Ready";
          return (
            <MenuCheckboxItem
              key={environment.environmentId}
              checked={checked}
              closeOnClick={false}
              onCheckedChange={(nextChecked) => {
                const next = new Set(selectedEnvironments.map((entry) => entry.environmentId));
                if (nextChecked) next.add(environment.environmentId);
                else next.delete(environment.environmentId);
                onSelectionChange(next.size === environments.length ? null : next);
              }}
            >
              <span className="flex min-w-0 items-center gap-3">
                <span className="min-w-0 flex-1 truncate">{environment.label}</span>
                {showUsageStatus ? (
                  <span
                    className={cn(
                      "shrink-0 text-xs text-muted-foreground",
                      environment.error !== null && "text-destructive",
                    )}
                  >
                    {status}
                  </span>
                ) : null}
              </span>
            </MenuCheckboxItem>
          );
        })}
        {environments.length === 0 ? (
          <p className="px-2 py-2 text-xs text-muted-foreground">No computers connected.</p>
        ) : null}
        {showUsageStatus && isPartial ? (
          <p className="px-2 py-2 text-xs text-muted-foreground">
            Totals are partial while selected computers scan.
          </p>
        ) : null}
        {showUsageStatus ? (
          <UsageCoverageNotice
            environments={selectedEnvironments}
            duplicateSources={duplicateSources}
            contractMismatches={contractMismatches}
          />
        ) : null}
        <MenuSeparator />
        <MenuItem onClick={onOpenModelPrices}>
          <SlidersHorizontalIcon aria-hidden />
          Model prices
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

/** Provider visibility shared by every tab. Stored as the hidden set. */
function UsageProviderFilter({
  hiddenProviders,
  onChange,
}: {
  readonly hiddenProviders: ReadonlySet<UsageProviderKind>;
  readonly onChange: (hiddenProviders: readonly UsageProviderKind[]) => void;
}) {
  const visible = PROVIDER_ORDER.filter((provider) => !hiddenProviders.has(provider));
  const label =
    visible.length === PROVIDER_ORDER.length
      ? "All providers"
      : visible.length === 0
        ? "No providers"
        : visible.length === 1
          ? PROVIDER_PRESENTATION[visible[0]!].label
          : `${visible.length} providers`;

  return (
    <Menu>
      <MenuTrigger render={<InlineButton />} className="group/usage-provider min-w-0 max-w-full">
        <WorkspaceBreadcrumbText className="@max-lg/usage:sr-only">{label}</WorkspaceBreadcrumbText>
        <span aria-hidden className="inline-flex items-center gap-1 @lg/usage:hidden">
          <BotIcon className="size-4" />
          <span className="hidden @xs/usage:inline">
            {visible.length === PROVIDER_ORDER.length ? "All" : visible.length}
          </span>
        </span>
        <ChevronDownIcon
          className="size-3.5 shrink-0 text-muted-foreground opacity-40 transition-opacity group-hover/usage-provider:opacity-100 group-focus-visible/usage-provider:opacity-100 group-data-popup-open/usage-provider:opacity-100"
          aria-hidden
        />
      </MenuTrigger>
      <MenuPopup align="start">
        <MenuCheckboxItem
          checked={hiddenProviders.size === 0}
          closeOnClick={false}
          onCheckedChange={(checked) => onChange(checked ? [] : PROVIDER_ORDER)}
        >
          All providers
        </MenuCheckboxItem>
        <MenuSeparator />
        {PROVIDER_ORDER.map((provider) => (
          <MenuCheckboxItem
            key={provider}
            checked={!hiddenProviders.has(provider)}
            closeOnClick={false}
            onCheckedChange={(checked) =>
              onChange(
                PROVIDER_ORDER.filter((entry) =>
                  entry === provider ? !checked : hiddenProviders.has(entry),
                ),
              )
            }
          >
            <span className="flex min-w-0 items-center gap-2">
              <ProviderMark provider={provider} className="size-3.5" />
              <span className="truncate">{PROVIDER_PRESENTATION[provider].label}</span>
            </span>
          </MenuCheckboxItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}

/**
 * Stand-in with the loaded page's shape, using the shared `Skeleton` bars so it
 * breathes with the same `animate-skeleton` pulse as every other loading state.
 * Replaced by results as soon as the first environment answers.
 */
function UsageSkeleton() {
  return (
    <div className="flex flex-col gap-6">
      <section className={SUMMARY_GRID}>
        <div className={ACCOUNT_LIST}>
          <div className="flex flex-col gap-1">
            <Skeleton className="h-10 w-36" />
            <Skeleton className="h-4 w-32" />
          </div>
          {/* Four placeholder rows fit beside the chart even as the provider catalog grows. */}
          {[1, 2, 3, 4].map((row) => (
            <div key={row} className="flex flex-col">
              <div className="flex min-h-5 items-center justify-between gap-4">
                <span className="flex items-center gap-2">
                  <Skeleton shape="pill" className="size-2 shrink-0" />
                  <Skeleton shape="pill" className="size-4 shrink-0" />
                  <Skeleton className="h-3.5 w-20" />
                </span>
                <Skeleton className="h-3.5 w-14" />
              </div>
              <Skeleton className="ml-10 h-4 w-36" />
            </div>
          ))}
        </div>

        <div className="flex flex-col gap-3">
          <Skeleton className="h-7 w-24" />
          <div className="flex flex-col gap-1">
            <Skeleton className="ml-16 h-56" />
            <Skeleton className="ml-16 h-4" />
          </div>
        </div>
      </section>

      <section className="flex flex-col gap-2.5">
        <h2 className="text-sm font-medium text-foreground">Totals</h2>
        <MetricSkeletons
          labels={["Processed tokens", "Cached input", "Uncached input", "Output", "Cache savings"]}
        />
      </section>

      <section className="grid gap-x-12 gap-y-8 lg:grid-cols-2">
        <div className="flex flex-col gap-2.5">
          <Skeleton className="h-5 w-28" />
          <Skeleton className="h-2" />
          <Skeleton className="h-4 w-72" />
        </div>
      </section>

      <section className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-sm font-medium text-foreground">Breakdown</h2>
          <Skeleton shape="card" className="h-7 w-28" />
        </div>
        <div className="border-y border-border/60 py-4">
          <Skeleton className="h-44" />
        </div>
      </section>
    </div>
  );
}

function MetricSkeletons({ labels }: { readonly labels: readonly string[] }) {
  return (
    <div className={TOTALS_GRID}>
      {labels.map((label) => (
        <div key={label} className="flex flex-col justify-between gap-0.5">
          <span className="text-xs text-muted-foreground">{label}</span>
          <Skeleton className="h-6 w-16" />
        </div>
      ))}
    </div>
  );
}
