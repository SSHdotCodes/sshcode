import { useAccountName } from "../../hooks/useAccountName";
import { usePrivateComputers } from "../../hooks/usePrivacyMode";
import { HarnessComparison } from "./HarnessComparison";
import { HarnessMascot } from "../HarnessMascot";
import { harnessMascotAgentId } from "@t3tools/shared/harnessMascots";
import { useAtomValue } from "@effect/atom-react";
import type {
  HarnessDefaultsPatch,
  ServerProvider,
  ServerSettings,
  EnvironmentId,
} from "@t3tools/contracts";
import {
  availableDefaultHarnesses,
  harnessDefaultsControls,
  harnessDefaultsSummary,
} from "@t3tools/shared/harnessDefaults";
import { ChevronDownIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";

import { toastCommandFailure } from "../../state/commandFailureToast";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";

const CONFIG = "__harness_config__";
/** What `harnessDefaultsSummary` says of a harness without a choice of its own. */
const NOTHING_CHOSEN = "Last used";

export function HarnessDefaultsSettings() {
  const connectedEnvironments = usePrivateComputers(useSettingsScope().connectedEnvironments);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  // This computer first, then the other machines in their usual order.
  const environments = [
    ...connectedEnvironments.filter(
      (environment) => environment.environmentId === primaryEnvironmentId,
    ),
    ...connectedEnvironments.filter(
      (environment) => environment.environmentId !== primaryEnvironmentId,
    ),
  ];
  return (
    <>
      <HarnessComparison />
      {environments.map((environment) => (
        <EnvironmentHarnessDefaults
          key={environment.environmentId}
          environmentId={environment.environmentId}
          label={environment.label}
          providers={environment.serverConfig?.providers ?? []}
          instances={environment.serverConfig?.settings.providerInstances ?? {}}
        />
      ))}
    </>
  );
}

/** What a folded row holds, in words; opens it. */
function FoldButton({
  label,
  summary,
  changed,
  open,
  onToggle,
}: {
  readonly label: string;
  readonly summary: string;
  readonly changed: boolean;
  readonly open: boolean;
  readonly onToggle: () => void;
}) {
  return (
    <button
      type="button"
      aria-expanded={open}
      aria-label={`${label}: ${summary}`}
      onClick={onToggle}
      className="flex min-w-0 items-center justify-end gap-1.5 rounded-sm text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <span className={cn("truncate", changed && "text-foreground")}>{summary}</span>
      <ChevronDownIcon
        aria-hidden
        className={cn("size-3.5 shrink-0 transition-transform", !open && "-rotate-90")}
      />
    </button>
  );
}

/** More harnesses than this fold into one row, so General starts with its settings. */
const SHOWN_HARNESSES = 3;

function EnvironmentHarnessDefaults({
  environmentId,
  label,
  providers,
  instances,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly instances: ServerSettings["providerInstances"];
}) {
  const query = useEnvironmentQuery(
    serverEnvironment.harnessDefaultsState({ environmentId, input: {} }),
  );
  const permission = useAtomValue(
    serverEnvironment.updateHarnessDefaults.permissionAtom(environmentId),
  );
  const runUpdate = useAtomCommand(serverEnvironment.updateHarnessDefaults, {
    reportFailure: true,
  });
  const [pending, setPending] = useState(false);
  // Each harness is one row that opens to its model and options, so a machine with a dozen
  // harnesses is a dozen rows, not fifty dropdowns that mostly say "Last used".
  const [openHarnesses, setOpenHarnesses] = useState<ReadonlySet<string>>(() => new Set());
  const state = query.data;
  const disabled = !permission || pending || !query.isSuccess;
  const accountName = useAccountName();
  const nameFor = (provider: ServerProvider) =>
    accountName(provider.instanceId, provider.displayName ?? provider.instanceId, provider.driver);
  const available = availableDefaultHarnesses(providers);
  const folds = available.length > SHOWN_HARNESSES;
  const [showAll, setShowAll] = useState(false);
  const changed = state
    ? available.filter(
        (provider) =>
          harnessDefaultsSummary(harnessDefaultsControls(provider, state)) !== NOTHING_CHOSEN,
      )
    : [];
  const update = async (patch: HarnessDefaultsPatch) => {
    setPending(true);
    try {
      const result = await runUpdate({ environmentId, input: patch });
      toastCommandFailure(result, "Harness defaults not saved");
    } finally {
      setPending(false);
    }
  };
  const picker = (
    title: string,
    value: string | undefined,
    configLabel: string,
    choices: ReadonlyArray<{ id: string; label: string }>,
    change: (value: string | null) => void,
  ) => (
    <Select
      value={value && choices.some((choice) => choice.id === value) ? value : CONFIG}
      disabled={disabled}
      onValueChange={(next) => {
        if (next !== null) change(next === CONFIG ? null : next);
      }}
    >
      <SelectTrigger size="sm" aria-label={title}>
        <SelectValue>
          {choices.find((choice) => choice.id === value)?.label ?? configLabel}
        </SelectValue>
      </SelectTrigger>
      <SelectPopup align="end" alignItemWithTrigger={false}>
        <SelectItem value={CONFIG}>{configLabel}</SelectItem>
        {choices.map((choice) => (
          <SelectItem key={choice.id} value={choice.id}>
            {choice.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
  return (
    <SettingsSection id={`harness-defaults-${environmentId}`} title={`Harnesses · ${label}`}>
      <SettingsRow
        id="default-harness"
        title="Default harness"
        description="New chats in every project on this computer use these defaults, even from your phone. Unset choices use your last pick."
        resetAction={
          state?.defaultHarness ? (
            <SettingResetButton
              disabled={disabled}
              label="default harness"
              onClick={() => void update({ defaultHarness: null })}
            />
          ) : null
        }
        control={picker(
          "Default harness",
          state?.defaultHarness,
          "Last used",
          available.map((provider) => ({
            id: provider.instanceId,
            label: nameFor(provider),
          })),
          (id) => void update({ defaultHarness: id as HarnessDefaultsPatch["defaultHarness"] }),
        )}
      />
      {state?.defaultHarness &&
      !available.some((provider) => provider.instanceId === state.defaultHarness) ? (
        <p className="text-sm text-muted-foreground">
          The selected harness is unavailable. New chats use the last-used harness.
        </p>
      ) : null}
      {query.error ? (
        <p role="alert" className="text-sm text-destructive">
          {query.error}
        </p>
      ) : null}
      {folds ? (
        <SettingsRow
          title="Model and effort"
          description="What new chats start with, for each harness."
          control={
            <FoldButton
              label={`Model and effort for each harness on ${label}`}
              summary={
                changed.length === 0
                  ? `${available.length} on last used`
                  : changed.length <= 2
                    ? `Set for ${changed.map(nameFor).join(" and ")}`
                    : `Set for ${changed.length} of ${available.length}`
              }
              changed={changed.length > 0}
              open={showAll}
              onToggle={() => setShowAll(!showAll)}
            />
          }
        />
      ) : null}
      {state && (showAll || !folds)
        ? available.map((provider) => {
            const controls = harnessDefaultsControls(provider, state);
            const name = nameFor(provider);
            const patch = (
              value: NonNullable<HarnessDefaultsPatch["harnesses"]>[typeof provider.instanceId],
            ) => void update({ harnesses: { [provider.instanceId]: value } });
            const isOpen = openHarnesses.has(provider.instanceId);
            return (
              <div key={provider.instanceId}>
                <SettingsRow
                  id={`harness-${provider.instanceId}`}
                  title={
                    <span className="flex items-center gap-2">
                      <HarnessMascot
                        driver={provider.driver}
                        agentId={harnessMascotAgentId(
                          provider.driver,
                          instances[provider.instanceId]?.config,
                        )}
                        still
                        size={24}
                      />
                      {name}
                    </span>
                  }
                  resetAction={
                    controls.override ? (
                      <SettingResetButton
                        disabled={disabled}
                        label={`${name} defaults`}
                        onClick={() => patch(null)}
                      />
                    ) : null
                  }
                  control={
                    <FoldButton
                      label={`${name} defaults`}
                      summary={harnessDefaultsSummary(controls)}
                      changed={controls.override !== undefined}
                      open={isOpen}
                      onToggle={() =>
                        setOpenHarnesses((current) => {
                          const next = new Set(current);
                          if (!next.delete(provider.instanceId)) next.add(provider.instanceId);
                          return next;
                        })
                      }
                    />
                  }
                />
                {isOpen ? (
                  <div className="pl-8">
                    <SettingsRow
                      id={`harness-model-${provider.instanceId}`}
                      title="Model"
                      description="Model for new chats using this harness."
                      control={picker(
                        `${name} model`,
                        controls.override?.model,
                        `Last used (or ${controls.nativeModelLabel})`,
                        provider.models.map((model) => ({ id: model.slug, label: model.name })),
                        (model) => patch({ model }),
                      )}
                    />
                    {controls.options.map((option) => {
                      // Catalog labels are capitalized on their own ("Service
                      // Tier"); after the harness name they read as one sentence.
                      // All-caps words such as "GPU" keep their case.
                      const optionTitle = `${name} ${option.label.replace(/\b[A-Z][a-z]/g, (word) => word.toLowerCase())}`;
                      return (
                        <SettingsRow
                          key={option.id}
                          id={`harness-option-${provider.instanceId}-${option.id}`}
                          title={option.label.replace(/(?!^)\b[A-Z][a-z]/g, (word) =>
                            word.toLowerCase(),
                          )}
                          resetAction={
                            controls.override?.options?.[option.id] ? (
                              <SettingResetButton
                                disabled={disabled}
                                label={optionTitle}
                                onClick={() => patch({ options: { [option.id]: null } })}
                              />
                            ) : null
                          }
                          control={picker(
                            optionTitle,
                            controls.override?.options?.[option.id],
                            `Last used (or ${option.options.find((choice) => choice.id === option.nativeValue)?.label ?? option.nativeValue ?? "Catalog default"})`,
                            option.options.map((choice) => ({
                              id: choice.id,
                              label: choice.label,
                            })),
                            (value) => patch({ options: { [option.id]: value } }),
                          )}
                        />
                      );
                    })}
                  </div>
                ) : null}
                {controls.warnings.map((warning) => (
                  <p key={warning} className="text-sm text-muted-foreground">
                    {warning}
                  </p>
                ))}
              </div>
            );
          })
        : null}
    </SettingsSection>
  );
}
