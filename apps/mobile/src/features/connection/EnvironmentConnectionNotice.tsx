import { AppActivityIndicator } from "../../components/AppActivityIndicator";
import { ConnectionTraceId } from "./ConnectionTraceId";
import {
  connectionRecovery,
  type ConnectionRecovery,
  type EnvironmentConnectionPresentation,
} from "@t3tools/client-runtime/connection";
import { SymbolView } from "../../components/AppSymbol";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/AppText";

function noticeNote(
  recovery: ConnectionRecovery,
  connection: EnvironmentConnectionPresentation,
  environmentLabel: string,
  resourceName: string,
): string {
  // Update guidance is the next step itself, so it takes the note's place.
  if (recovery.kind === "failed" && recovery.action === null && recovery.detail !== null) {
    return recovery.detail;
  }
  return connection.phase === "offline"
    ? `The ${resourceName} opens when your network returns.`
    : `The ${resourceName} opens once ${environmentLabel} is back.`;
}

/**
 * The pane an environment-backed sheet shows while its environment is not live. It
 * uses the chat's words for the cause, keeps motion for a reconnect in progress and
 * amber for a stopped connection, and offers the retry only where it can help.
 */
export function EnvironmentConnectionNotice(props: {
  readonly environmentLabel: string;
  readonly connection: EnvironmentConnectionPresentation;
  readonly resourceName: string;
  readonly onRetry: () => void;
}) {
  const recovery = connectionRecovery(props.connection, props.environmentLabel);
  if (recovery === null) {
    // Connected while the environment's data catches up: only the working motion.
    return (
      <View className="flex-1 items-center justify-center px-8">
        <AppActivityIndicator size="small" colorClassName={"accent-icon-muted"} />
      </View>
    );
  }
  // The raw failure is secondary to the cause; the guidance case already shows it.
  const technicalDetail =
    recovery.detail !== null && recovery.action !== null ? recovery.detail : null;

  return (
    <View className="flex-1 items-center justify-center px-8">
      <View className="max-w-[320px] items-center gap-3">
        {recovery.kind === "reconnecting" ? (
          <AppActivityIndicator size="small" colorClassName={"accent-icon-muted"} />
        ) : (
          <SymbolView
            name={recovery.kind === "failed" ? "exclamationmark.triangle" : "wifi.slash"}
            size={24}
            tintColorClassName={
              recovery.kind === "failed" ? "accent-warning-foreground" : "accent-icon-muted"
            }
            type="monochrome"
          />
        )}

        <Text className="text-center text-lg font-t3-bold text-foreground">{recovery.title}</Text>
        <Text className="text-center text-sm leading-normal text-foreground-muted">
          {noticeNote(recovery, props.connection, props.environmentLabel, props.resourceName)}
        </Text>
        {technicalDetail !== null || props.connection.traceId ? (
          <Text selectable className="text-center text-xs leading-normal text-foreground-muted">
            {technicalDetail}
            {props.connection.traceId ? (
              <ConnectionTraceId traceId={props.connection.traceId} />
            ) : null}
          </Text>
        ) : null}

        {recovery.action !== null ? (
          <Pressable
            accessibilityRole="button"
            className="mt-1 min-h-[44px] justify-center rounded-full bg-subtle px-4 py-2.5 active:opacity-70"
            onPress={props.onRetry}
          >
            <Text className="text-sm font-t3-bold text-foreground">{recovery.action}</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}
