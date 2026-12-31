import type { EnvironmentId } from "@t3tools/contracts";
import { Link2Icon } from "lucide-react";

import { useEnvironmentServerSettings, useUpdateEnvironmentSettings } from "~/hooks/useSettings";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./settingsLayout";

/** Show the switch whenever the server recognizes the setting, including while links are off. */
export function RemoteLinksSwitchSetting({ environmentId }: { environmentId: EnvironmentId }) {
  const settings = useEnvironmentServerSettings(environmentId);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  if (settings?.remoteLinks === undefined) return null;
  return (
    <SettingsSection
      title="Link chats with other computers"
      hideTitle
      icon={<Link2Icon aria-hidden className="size-4" />}
    >
      <RemoteLinksSwitchRow
        enabled={settings.remoteLinks}
        onChange={(enabled) => void updateSettings({ remoteLinks: enabled })}
      />
    </SettingsSection>
  );
}

export function RemoteLinksSwitchRow({
  enabled,
  onChange,
}: {
  enabled: boolean;
  onChange: (enabled: boolean) => void;
}) {
  return (
    <SettingsRow
      title="Link chats with other computers"
      description={`Lets a chat here join a chat on another computer by invite.${enabled ? "" : " Off until you turn it on."}`}
      control={
        <Switch
          checked={enabled}
          onCheckedChange={(checked) => onChange(Boolean(checked))}
          aria-label="Link chats with other computers"
        />
      }
    />
  );
}
