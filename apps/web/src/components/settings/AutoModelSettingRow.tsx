import { useClientSettings, useUpdateClientSettings } from "../../hooks/useSettings";
import { Switch } from "../ui/switch";
import { ScopedSwitch } from "./ScopedSwitch";
import { SettingsRow } from "./settingsLayout";
import { searchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

/** The same switch as the small Auto chip in the composer's model picker. */
export function AutoModelSettingRow() {
  const enabled = useClientSettings((settings) => settings.autoModelEnabled);
  const updateClientSettings = useUpdateClientSettings();
  return (
    <>
      <SettingsRow
        {...searchableSetting("auto-model")}
        description="For a new chat, Auto suggests a model based on the task, your choices over the last 30 days, and remaining usage limits. You decide whether to switch."
        control={
          <Switch
            checked={enabled}
            onCheckedChange={(checked) => {
              void updateClientSettings({ autoModelEnabled: Boolean(checked) }).catch(
                () => undefined,
              );
            }}
            aria-label="Auto model suggestions"
          />
        }
      />
      {enabled ? <AutoModelDecisionRow /> : null}
    </>
  );
}

/** Whether the server may ask an outside decision model about a first message. */
function AutoModelDecisionRow() {
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("auto-model-decision")}
      description="Auto checks the first message with Perplexity on OpenRouter using zero data retention. If unavailable, Gemini Decision 2 can use your Ultra key on Google AI Studio. Google may retain prompts for abuse checks. Turn off to keep decisions on this computer."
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
