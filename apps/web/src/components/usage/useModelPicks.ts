import { isOutOfReach } from "@t3tools/client-runtime/connection";
import { usageLoadingState } from "@t3tools/client-runtime/state/usage-progress";
import { createModelPickGuidanceAtom } from "@t3tools/client-runtime/state/model-picks";
import { useAtomValue } from "@effect/atom-react";
import { EnvironmentId, USAGE_CONTRACT_VERSION, type UsageProviderKind } from "@t3tools/contracts";
import {
  buildModelPicks,
  modelPickProviders,
  effortOfSelection,
  PICKS_WINDOW_DAYS,
} from "@t3tools/shared/modelPickEvidence";
import { makeWindow } from "@t3tools/shared/usageFormat";
import type { EnvironmentUsage } from "@t3tools/shared/usageMerge";
import { Atom } from "effect/reactivity";
import { useMemo } from "react";
import { useTodayStartMs } from "../../hooks/useNowMinute";
import { usePrimarySettings } from "../../hooks/useSettings";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment, subagentRankingsEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { useUsage } from "../../state/usage";
import { useBenchmarkTable } from "./useBenchmarkTable";
import { PROVIDER_PRESENTATION } from "./usageProviders";

const guidanceAtom = createModelPickGuidanceAtom(
  serverEnvironment,
  environmentPresentations,
  environmentSession,
);

/** Every selected environment's grades in one atom, so the hook count never changes. */
const rankingsAtom = Atom.family((key: string) =>
  Atom.make((get) =>
    key === ""
      ? []
      : key.split("\n").map((id) => {
          const environmentId = EnvironmentId.make(id);
          const snapshot = get(subagentRankingsEnvironment.snapshotAtom(environmentId));
          return snapshot === null ? null : { ...snapshot, environmentId };
        }),
  ),
);

/** Cached evidence shared by the Usage cards and the first-prompt recommendation. */
export function useModelPicks(
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null,
  hiddenProviders: ReadonlySet<UsageProviderKind>,
  now: number,
  purpose: "cards" | "suggestion" = "suggestion",
) {
  const today = useTodayStartMs();
  const window = useMemo(() => makeWindow(PICKS_WINDOW_DAYS, new Date(today)), [today]);
  // Opening a composer should not start a month of report queries.
  const { guidance, pending } = useAtomValue(
    guidanceAtom(purpose === "cards" ? window.sinceDay : null),
  );
  const { selectedEnvironments, shown } = useUsage(window, selectedEnvironmentIds, hiddenProviders);
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const environmentKey = selectedEnvironments
    .map((environment) => environment.environmentId)
    .join("\n");
  const snapshots = useAtomValue(rankingsAtom(environmentKey));
  const table = useBenchmarkTable(
    selectedEnvironments.map((environment) => environment.environmentId),
    now,
  );
  // Benchmarks are read at the effort new chats start with, not each model's top setting.
  const effort = usePrimarySettings((settings) =>
    effortOfSelection(settings.defaultModelSelection),
  );
  const planPrices = usePrimarySettings((settings) => settings.usagePlanPrices);
  const providers = useMemo(
    () =>
      selectedEnvironments.flatMap((environment) =>
        modelPickProviders(
          environment.environmentId,
          presentations.get(environment.environmentId)?.serverConfig,
        ),
      ),
    [presentations, selectedEnvironments],
  );

  const picks = useMemo(() => {
    const environments: EnvironmentUsage[] = selectedEnvironments.flatMap((environment) =>
      environment.summary === null
        ? []
        : [
            {
              environmentId: environment.environmentId,
              label: environment.label,
              summary: environment.summary,
            },
          ],
    );
    return buildModelPicks({
      ...guidance,
      environments,
      contractVersion: USAGE_CONTRACT_VERSION,
      hiddenProviders,
      providers,
      snapshots,
      table,
      effort,
      planPrices,
      providerLabel: (provider) => PROVIDER_PRESENTATION[provider].label,
      timeZone: window.timeZone,
      // A pick stands on the account a new chat would start on, where accounts share new chats.
      balanceAccounts: (environmentId) =>
        environmentId === undefined ||
        presentations.get(EnvironmentId.make(environmentId))?.serverConfig?.settings
          ?.balanceAccounts === true,
      now,
    });
  }, [
    effort,
    guidance,
    hiddenProviders,
    now,
    planPrices,
    presentations,
    providers,
    selectedEnvironments,
    snapshots,
    table,
    window,
  ]);

  const progress = usageLoadingState(
    selectedEnvironments.filter((environment) => {
      const connection = presentations.get(environment.environmentId)?.connection;
      return connection === undefined || !isOutOfReach(connection);
    }),
  );
  const loading =
    pending ||
    progress.everyProvider ||
    [...progress.providers].some((provider) => !hiddenProviders.has(provider));
  return { picks, providers, table, shown, loading };
}
