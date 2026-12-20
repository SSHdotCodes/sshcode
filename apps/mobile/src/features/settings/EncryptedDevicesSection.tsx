import { useAtomValue } from "@effect/atom-react";
import {
  AuthAccessReadScope,
  EnvironmentAuthorizationError,
  formatE2eDeviceSubline,
  type E2eDeviceRecord,
  type EnvironmentId,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as Schema from "effect/Schema";
import { useState } from "react";
import { Alert, Pressable, View } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { cn } from "../../lib/cn";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";
import { formatSettingsStatusDate } from "./lib/settingsStatusDate";

const LOAD_ERROR_MESSAGE = "Couldn't load encrypted devices.";
const REMOVE_CONFIRM_DESCRIPTION =
  "It can't connect with encryption anymore. To use it again, pair it again.";
const isAuthorizationFailure = Schema.is(EnvironmentAuthorizationError);

export function EncryptedDevicesSection({
  environmentId,
  connected,
}: {
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
}) {
  const canReadAccess = useEnvironmentScope(environmentId, AuthAccessReadScope);
  const query = useEnvironmentQuery(
    connected && canReadAccess ? serverEnvironment.e2eDevices({ environmentId, input: {} }) : null,
  );
  const canRemove = useAtomValue(serverEnvironment.removeE2eDevice.permissionAtom(environmentId));
  const removeDevice = useAtomCommand(serverEnvironment.removeE2eDevice, {
    reportFailure: false,
  });
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const lacksAccess = !canReadAccess || isAuthorizationFailure(query.failure);
  const hasLoadError = connected && !lacksAccess && query.error !== null;
  const devices = query.data?.devices ?? [];
  if (!connected || lacksAccess || (devices.length === 0 && !hasLoadError)) return null;

  const handleRemove = async (device: E2eDeviceRecord) => {
    if (!connected || !canRemove || removingId !== null) return;
    setRemovingId(device.id);
    setError(null);
    const result = await removeDevice({ environmentId, input: { id: device.id } });
    setRemovingId(null);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const cause = squashAtomCommandFailure(result);
        setError(cause instanceof Error ? cause.message : "Could not remove device.");
      }
      return;
    }
    query.refresh();
  };

  const confirmRemove = (device: E2eDeviceRecord) =>
    Alert.alert(`Remove ${device.label}?`, REMOVE_CONFIRM_DESCRIPTION, [
      { text: "Cancel", style: "cancel" },
      {
        text: "Remove",
        style: "destructive",
        onPress: () => void handleRemove(device),
      },
    ]);

  return (
    <SettingsSection title="Encrypted devices">
      {devices.map((device, index) => {
        const isRemoving = removingId === device.id;
        const removeDisabled = !connected || !canRemove || removingId !== null;
        return (
          <View
            key={device.id}
            className={cn(
              "min-h-18 flex-row items-center gap-3 px-4 py-3",
              index > 0 && "border-t border-border-subtle",
            )}
          >
            <View className="min-w-0 flex-1 gap-1">
              <View className="flex-row items-center gap-2">
                <Text numberOfLines={1} className="shrink text-base text-foreground">
                  {device.label}
                </Text>
                {device.current ? (
                  <View className="rounded-md border border-border-subtle bg-subtle px-1.5 py-0.5">
                    <Text className="text-2xs text-foreground-muted">This device</Text>
                  </View>
                ) : null}
              </View>
              <Text className="text-sm text-foreground-muted">
                {formatE2eDeviceSubline(device, formatSettingsStatusDate)}
              </Text>
            </View>
            {!device.current ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Remove ${device.label}`}
                hitSlop={8}
                disabled={removeDisabled}
                onPress={() => confirmRemove(device)}
                className="min-h-11 justify-center px-2 active:opacity-70"
              >
                <Text
                  className={cn(
                    "text-sm font-t3-medium",
                    removeDisabled ? "text-foreground-muted" : "text-danger-foreground",
                  )}
                >
                  {isRemoving ? "Removing…" : "Remove"}
                </Text>
              </Pressable>
            ) : null}
          </View>
        );
      })}
      {hasLoadError ? (
        <Text
          accessibilityRole="alert"
          className={cn(
            "px-4 text-sm text-danger-foreground",
            devices.length > 0 ? "pb-3" : "py-3",
          )}
        >
          {LOAD_ERROR_MESSAGE}
        </Text>
      ) : null}
      {error ? (
        <Text accessibilityRole="alert" className="px-4 pb-3 text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
    </SettingsSection>
  );
}
