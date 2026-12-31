import { useAccountName } from "../../hooks/useAccountName";
import { useAtomValue } from "@effect/atom-react";
import {
  combinableRingDrivers,
  isLimitRingShown,
  summarizeProviderLimits,
} from "@t3tools/client-runtime/limits-glance";
import {
  chooseUsageRing,
  chooseUsageShownAs,
  type UsageShownAs,
} from "@t3tools/client-runtime/state/shared-choices";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts";
import {
  collectLimitAccounts,
  collectLimitPools,
  limitPoolIconUrl,
  recentUseBySource,
} from "@t3tools/shared/usageLimits";
import { useMemo } from "react";

import { useNowMinuteMs } from "../../hooks/useNowMinute";
import { environmentPresentations } from "../../state/presentation";
import { updateSharedChoices, useSharedChoices } from "../../state/sharedChoices";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Checkbox } from "../ui/checkbox";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { searchableSetting } from "./settingsSearch";
import { SettingsRow } from "./settingsLayout";

const SHOWN_AS: ReadonlyArray<{ readonly value: UsageShownAs; readonly label: string }> = [
  { value: "rings", label: "Rings" },
  { value: "bars", label: "Bars" },
];

/**
 * Which plans have a usage ring in the sidebar and on the phone, whose plans share one, and
 * whether the sidebar draws them as bars.
 */
export function UsageRingsSettingRow() {
  const accountName = useAccountName();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const now = useNowMinuteMs();
  const { usageRings, usageShownAs } = useSharedChoices();
  const shownAs = usageShownAs?.value ?? "rings";
  const plans = useMemo(
    () =>
      summarizeProviderLimits(
        collectLimitPools(
          collectLimitAccounts(presentations, { now }),
          now,
          recentUseBySource(presentations),
        ),
        now,
      ),
    [now, presentations],
  );
  const choose = (change: Parameters<typeof chooseUsageRing>[1]) =>
    updateSharedChoices((choices) => chooseUsageRing(choices, change, Date.now()));
  return (
    <SettingsRow
      {...searchableSetting("usage-rings")}
      description={
        plans.length === 0
          ? "Plans that report their limits get a ring at the bottom of the sidebar."
          : shownAs === "bars"
            ? "Which plans show a bar at the bottom of the sidebar and a ring on your phone. Usage lists them all."
            : "Which plans show a ring at the bottom of the sidebar and on your phone. Usage lists them all."
      }
      control={
        plans.length === 0 ? null : (
          <div className="flex items-center gap-2">
            <span className="text-sm text-muted-foreground">Show as</span>
            <ToggleGroup
              aria-label="Show as"
              value={[shownAs]}
              onValueChange={(next) => {
                const picked = SHOWN_AS.find(({ value }) => value === next[0])?.value;
                if (picked !== undefined && picked !== shownAs)
                  updateSharedChoices((choices) => chooseUsageShownAs(choices, picked, Date.now()));
              }}
            >
              {SHOWN_AS.map(({ value, label }) => (
                <Toggle key={value} value={value}>
                  {label}
                </Toggle>
              ))}
            </ToggleGroup>
          </div>
        )
      }
    >
      {plans.length === 0 ? null : (
        <div className="grid grid-cols-1 gap-x-6 gap-y-2 pb-3 pt-1 sm:grid-cols-2">
          {plans.map((plan) => {
            const provider = PROVIDER_DISPLAY_NAMES[plan.driver] ?? String(plan.driver);
            const name =
              plan.pool.label === null
                ? provider
                : accountName(plan.pool.key, plan.pool.label, plan.driver);
            return (
              <label
                key={plan.pool.key}
                className="flex min-w-0 cursor-pointer items-center gap-2 text-sm text-foreground"
              >
                <Checkbox
                  checked={isLimitRingShown(plan, usageRings?.shown)}
                  onCheckedChange={(checked) =>
                    choose({ ring: plan.pool.key, shown: Boolean(checked) })
                  }
                />
                <ProviderInstanceIcon
                  driverKind={plan.driver}
                  displayName={name}
                  acpRegistryIconUrl={limitPoolIconUrl(plan.pool)}
                  className="size-4 shrink-0"
                  iconClassName="size-4"
                />
                <span className="truncate">{name}</span>
              </label>
            );
          })}
          {combinableRingDrivers(plans).map(({ driver, plans: count }) => (
            <label
              key={`combine:${driver}`}
              className="flex min-w-0 cursor-pointer items-center gap-2 text-sm text-foreground"
            >
              <Checkbox
                checked={usageRings?.combined.includes(driver) ?? false}
                onCheckedChange={(checked) => choose({ driver, combined: Boolean(checked) })}
              />
              <span className="truncate">
                One {shownAs === "bars" ? "bar" : "ring"} for {count}{" "}
                {PROVIDER_DISPLAY_NAMES[driver] ?? String(driver)} plans
              </span>
            </label>
          ))}
        </div>
      )}
    </SettingsRow>
  );
}
