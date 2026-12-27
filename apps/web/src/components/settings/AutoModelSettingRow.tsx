import { autoModelAvailable, autoModelReportLine } from "@t3tools/client-runtime/auto-model";
import { AuthSettingsWriteScope, type EnvironmentId } from "@t3tools/contracts";
import { useState } from "react";

import { useEnvironment } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useSetAutoModelEnabled } from "../../hooks/useSettings";
import { ScopedSwitch } from "./ScopedSwitch";
import { SettingsRow, useSettingsSearchTargetId } from "./settingsLayout";
import { searchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

/** Suggestions above a new chat's model. A chat on Auto never gets one. */
export function AutoModelSettingRow() {
  const enabled = useScopedSettings((settings) => settings.autoModelEnabled);
  const targetId = useSettingsSearchTargetId();
  const suggestions = searchableSetting("auto-model");
  const setEnabled = useSetAutoModelEnabled();
  const { target } = useSettingsScope();
  const environment = useEnvironment(target?.environmentId ?? null);
  const hasAuto = autoModelAvailable(environment?.serverConfig);
  return (
    <>
      <SettingsRow
        serverScoped
        compactControl
        title={suggestions.title}
        id={!enabled && targetId === "auto-model-decision" ? targetId : suggestions.id}
        description={`For a new chat, suggests a model based on the task, your choices over the last 30 days, and remaining usage limits. You decide whether to switch. ${hasAuto ? "Chats on Auto do not use it. " : ""}Syncs everywhere.`}
        control={
          <ScopedSwitch
            settingKeys={["autoModelEnabled"]}
            checked={enabled}
            onCheckedChange={(checked) => setEnabled(Boolean(checked))}
            aria-label="Suggest a better model"
          />
        }
      />
      {enabled ? <AutoModelDecisionRow /> : null}
    </>
  );
}

/** How the picks of new chats on Auto have gone. Nothing until there are enough to say something. */
export function AutoModelReportRow() {
  const { target } = useSettingsScope();
  const environment = useEnvironment(target?.environmentId ?? null);
  const canRead = useEnvironmentScope(target?.environmentId ?? null, AuthSettingsWriteScope);
  return target && canRead && autoModelAvailable(environment?.serverConfig) ? (
    <AutoModelReport key={target.environmentId} environmentId={target.environmentId} />
  ) : null;
}

function AutoModelReport(props: { readonly environmentId: EnvironmentId }) {
  // The month as this device sees it, read once per visit.
  const [since] = useState(() => {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), 1).toISOString();
  });
  const report = useEnvironmentQuery(
    serverEnvironment.autoModelReport({
      environmentId: props.environmentId,
      input: { since },
    }),
  );
  const line = autoModelReportLine(report.data);
  return line === null ? null : (
    <SettingsRow serverScoped title="How Auto is doing" description={line} />
  );
}

/** Whether the server may ask an outside decision model about a first message. */
function AutoModelDecisionRow() {
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      serverScoped
      compactControl
      {...searchableSetting("auto-model-decision")}
      description="Checks the first message with Perplexity on OpenRouter using zero data retention. If unavailable, Gemini Decision 2 can use your Google AI Studio key. Google may retain prompts for abuse checks. Turn off to keep decisions on this computer."
      settingKeys={["autoModelDecision"]}
      control={
        <ScopedSwitch
          settingKeys={["autoModelDecision"]}
          checked={settings.autoModelDecision}
          onCheckedChange={(checked) => updateSettings({ autoModelDecision: Boolean(checked) })}
          aria-label="Ask a decision model"
        />
      }
    />
  );
}
