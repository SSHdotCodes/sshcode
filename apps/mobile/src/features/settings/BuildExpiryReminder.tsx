import { requireOptionalNativeModule } from "expo";
import { requestPermissionsAsync } from "expo-notifications";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, Linking, Platform } from "react-native";

import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { AppText as Text } from "../../components/AppText";
import { SettingsActionRow } from "./components/SettingsActionRow";
import { SettingsSection } from "./components/SettingsSection";

const controls = requireOptionalNativeModule<{
  refreshBuildExpiryWarning?: () => Promise<string>;
}>("T3NativeControls");

function reminderCopy(status: string) {
  switch (status) {
    case "needsPermission":
      return {
        label: "Enable expiry reminder",
        message: "Allow notifications for a reminder two days before this build stops opening.",
      };
    case "denied":
      return {
        label: "Open iOS Settings",
        message: "Allow notifications for SSHCode in iOS Settings to get the expiry reminder.",
      };
    case "scheduled":
      return { message: "iOS has scheduled a reminder before this build stops opening." };
    case "pastDue":
      return { message: "This build expires soon. Install a renewed build." };
    case "unreadable":
      return { label: "Try again", message: "SSHCode couldn’t read this build’s expiry date." };
    default:
      return { label: "Try again", message: "SSHCode couldn’t confirm the expiry reminder." };
  }
}

// Local reminders work on personal-team builds without push registration or T3 Connect.
export function BuildExpiryReminder() {
  const [status, setStatus] = useState("noProfile");
  const [busy, setBusy] = useState(false);
  const acting = useRef(false);
  const revision = useRef(0);

  const refresh = useCallback(async () => {
    const current = ++revision.current;
    const result = await settlePromise(async () => controls?.refreshBuildExpiryWarning?.());
    if (current === revision.current) {
      setStatus(result._tag === "Success" ? (result.value ?? "noProfile") : "failed");
    }
  }, []);

  useEffect(() => {
    if (Platform.OS !== "ios" || !controls?.refreshBuildExpiryWarning) return;
    void refresh();
    const listener = AppState.addEventListener("change", (state) => {
      if (state === "active") void refresh();
    });
    return () => {
      revision.current++;
      listener.remove();
    };
  }, [refresh]);

  if (status === "noProfile") return null;
  const { label, message } = reminderCopy(status);

  async function act() {
    if (acting.current) return;
    acting.current = true;
    setBusy(true);
    try {
      if (status === "denied") {
        const opened = await settlePromise(() => Linking.openSettings());
        if (opened._tag === "Failure") setStatus("failed");
        return;
      }
      if (status === "needsPermission") {
        // Only an explicit tap may show the system prompt. Never enroll in remote push.
        const permission = await settlePromise(() =>
          requestPermissionsAsync({
            ios: { allowAlert: true, allowSound: true, allowBadge: false },
          }),
        );
        if (permission._tag === "Failure") {
          setStatus("failed");
          return;
        }
      }
      await refresh();
    } finally {
      acting.current = false;
      setBusy(false);
    }
  }

  return (
    <SettingsSection title="Build expiry">
      <Text className="px-4 py-3 text-base text-foreground-muted">{message}</Text>
      {label ? (
        <SettingsActionRow
          icon="bell.badge"
          label={label}
          disabled={busy}
          loading={busy}
          onPress={() => void act()}
        />
      ) : null}
    </SettingsSection>
  );
}
