import { useAtomValue } from "@effect/atom-react";
import {
  AVAILABLE_CONNECTION_STATE,
  connectionEncryptionText,
  presentConnectionState,
} from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { Alert, View } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { environmentCatalog } from "../../connection/catalog";
import { relayEnvironmentDiscovery } from "../../state/relay";
import { environmentSession } from "../../state/session";
import { AddThisPhone } from "../cloud/AddThisPhone";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatSettingsStatusDate } from "../settings/lib/settingsStatusDate";
import { SettingsActionRow } from "../settings/components/SettingsActionRow";
import { SettingsSection } from "../settings/components/SettingsSection";
import { ConnectionTraceId } from "./ConnectionTraceId";
import { connectionDetailsPresentation, connectionDoctorPresentation } from "./connection-doctor";

export function ConnectionDoctor({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const entry = useAtomValue(environmentCatalog.catalogValueAtom).entries.get(environmentId);
  const stateResult = useAtomValue(environmentCatalog.stateAtom(environmentId));
  const network = useAtomValue(environmentCatalog.networkStatusValueAtom);
  const discovery = useAtomValue(relayEnvironmentDiscovery.stateValueAtom);
  const retry = useAtomCommand(environmentCatalog.retryNow, "connection retry");
  const refreshRelay = useAtomCommand(relayEnvironmentDiscovery.refresh, "relay status refresh");
  const connectUnencrypted = useAtomCommand(
    environmentCatalog.connectWithoutEncryption,
    "connect without encryption",
  );
  const encryptAgain = useAtomCommand(
    environmentCatalog.stopConnectingWithoutEncryption,
    "use encryption again",
  );
  // Owner rights as the live connection itself says, never a cached config's.
  const ownerAccess = useAtomValue(environmentSession.ownerAccessAtom(environmentId));
  const state = Option.getOrElse(AsyncResult.value(stateResult), () => AVAILABLE_CONNECTION_STATE);
  const discovered = discovery.environments.get(environmentId);
  const relayStatus =
    discovered?.availability === "offline" || discovered?.availability === "online"
      ? Option.getOrNull(discovered.status)
      : null;
  const doctor = entry
    ? connectionDoctorPresentation({
        computer: { name: entry.target.label },
        entry,
        state,
        network,
        relayStatus,
      })
    : null;
  if (entry === undefined) return null;
  const details = connectionDetailsPresentation({ entry, state });
  const presented = presentConnectionState(state);
  const encryption = connectionEncryptionText(presented);
  return (
    <>
      <SettingsSection title="Connection details">
        <View className="gap-1 px-4 py-3">
          <Text className="text-sm text-foreground">{details.stage}</Text>
          {details.activeRoute ? (
            <Text className="text-sm text-foreground-muted">Route: {details.activeRoute}</Text>
          ) : null}
          {details.retryAt === null ? null : (
            <Text className="text-sm text-foreground-muted">
              Next retry: {formatSettingsStatusDate(details.retryAt)}
            </Text>
          )}
          {encryption === null ? null : (
            <Text className="text-sm text-foreground-muted">
              {presented.encryption === "none-chosen"
                ? "Not encrypted, by your choice"
                : encryption}
            </Text>
          )}
          {presented.identityWarning === undefined ? null : (
            <Text selectable className="text-sm text-danger-foreground">
              {presented.identityWarning}
            </Text>
          )}
        </View>
        {presented.plaintextOffer ? (
          <SettingsActionRow
            icon={{ ios: "lock.open", android: "lock" }}
            label="Connect without encryption"
            tone="danger"
            onPress={() =>
              Alert.alert(
                "Connect without encryption?",
                "The encrypted connection didn't work. Without it, the T3 Connect relay or the network in between can read this connection until you turn encryption back on.",
                [
                  { text: "Cancel", style: "cancel" },
                  {
                    text: "Connect",
                    style: "destructive",
                    onPress: () => void connectUnencrypted(environmentId),
                  },
                ],
              )
            }
          />
        ) : null}
        {presented.encryption === "none-chosen" ? (
          <SettingsActionRow
            icon={{ ios: "lock", android: "lock" }}
            label="Use encryption again"
            onPress={() => void encryptAgain(environmentId)}
          />
        ) : null}
      </SettingsSection>
      {ownerAccess === "owner" || ownerAccess === "t3-connect" ? (
        <SettingsSection title="Owner access">
          <View className="gap-2 px-4 py-3">
            {ownerAccess === "owner" ? (
              <Text className="text-sm text-foreground-muted">
                This phone has full owner rights on this computer.
              </Text>
            ) : (
              <AddThisPhone environmentId={environmentId} />
            )}
          </View>
        </SettingsSection>
      ) : null}
      {doctor === null ? null : (
        <SettingsSection title="Connection doctor">
          <View className="gap-1 px-4 py-3">
            <Text className="text-base font-t3-medium text-foreground">{doctor.summary}</Text>
            <Text className="text-sm text-foreground-muted">{doctor.nextStep}</Text>
          </View>
          {doctor.routes.map((route) => (
            <View key={route.routeId} className="gap-1 px-4 py-3">
              <Text className="text-base font-t3-medium text-foreground">{route.label}</Text>
              <Text className="text-sm text-foreground">{route.summary}</Text>
              {route.nextStep ? (
                <Text className="text-sm text-foreground-muted">{route.nextStep}</Text>
              ) : null}
              {route.detail ? (
                <Text selectable className="text-sm text-foreground-muted">
                  {route.detail}
                  {route.traceId ? <ConnectionTraceId traceId={route.traceId} /> : null}
                </Text>
              ) : null}
            </View>
          ))}
          <SettingsActionRow
            icon="arrow.clockwise"
            label="Try again"
            onPress={() => {
              void retry(environmentId);
              if (doctor.routes.some((route) => route.routeId === "relay")) void refreshRelay();
            }}
          />
        </SettingsSection>
      )}
    </>
  );
}
