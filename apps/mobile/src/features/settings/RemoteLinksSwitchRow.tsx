import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { useState } from "react";
import { Platform, Pressable } from "react-native";

import { ListRowLayout } from "../../components/ListRowLayout";
import { ThemedSwitch } from "../../components/ThemedSwitch";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { alertSettingsNotSaved } from "./settingsNotSavedAlert";

const LABEL = "Link chats with other computers";
const DESCRIPTION = "Lets a chat here join a chat on another computer by invite.";

/** Show the switch whenever the server recognizes the setting, including while links are off. */
export function RemoteLinksSwitchRow({
  environmentId,
  connected = true,
}: {
  readonly environmentId: EnvironmentId;
  readonly connected?: boolean;
}) {
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canUpdate = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(environmentId, {
      patch: { remoteLinks: true },
    }),
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "link chats setting",
    reportFailure: false,
  });
  const [optimistic, setOptimistic] = useState<boolean | null>(null);

  const stored = config?.settings.remoteLinks;
  if (stored === undefined) return null;

  const enabled = optimistic ?? stored;
  const disabled = !connected || !canUpdate || optimistic !== null;

  const description = enabled ? DESCRIPTION : `${DESCRIPTION} Off until you turn it on.`;

  const toggle = async (next: boolean) => {
    if (disabled) return;
    setOptimistic(next);
    const result = await updateSettings({
      environmentId,
      input: { patch: { remoteLinks: next } },
    });
    setOptimistic(null);
    alertSettingsNotSaved([{ label: config?.environment.label ?? "This computer", result }]);
  };

  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel={LABEL}
      accessibilityHint={description}
      accessibilityState={{ checked: enabled, disabled }}
      disabled={disabled}
      onPress={() => void toggle(!enabled)}
      className="active:opacity-70"
    >
      <ListRowLayout
        icon="link"
        label={LABEL}
        description={description}
        disabled={disabled}
        accessory={
          <ThemedSwitch
            accessibilityLabel={LABEL}
            accessibilityHint={description}
            disabled={disabled}
            style={Platform.OS === "ios" ? { alignSelf: "center" } : undefined}
            value={enabled}
            onValueChange={(next) => void toggle(next)}
          />
        }
      />
    </Pressable>
  );
}
