import { agentTokenCostLine } from "@t3tools/client-runtime/state/agent-behavior";
import { AuthDiagnosticsReadScope, type EnvironmentId } from "@t3tools/contracts";
import type { AgentTokenLevel } from "@t3tools/shared/agentTokenEstimates";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../../components/AppText";
import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { useEnvironmentScope } from "../../../state/session";

/**
 * What this Token use level adds to each request, measured by the machine the phone shows
 * first. Tapping the line opens one row per harness used in the last 7 days.
 */
export function TokenCostLine({
  level,
  environmentId,
}: {
  readonly level: AgentTokenLevel;
  readonly environmentId: EnvironmentId;
}) {
  const [open, setOpen] = useState(false);
  const canRead = useEnvironmentScope(environmentId, AuthDiagnosticsReadScope);
  const result = useEnvironmentQuery(
    canRead ? serverEnvironment.agentTokenCost({ environmentId, input: {} }) : null,
  );
  const view = agentTokenCostLine(level, result.data);
  if (view === null) return null;
  const line = (
    <Text className="text-xs text-foreground-muted" style={{ fontVariant: ["tabular-nums"] }}>
      {view.line}
    </Text>
  );
  if (view.rows.length === 0) return line;
  return (
    <View className="gap-1">
      <Pressable
        accessibilityRole="button"
        accessibilityHint="Shows each harness you used this week"
        onPress={() => setOpen(!open)}
      >
        {line}
      </Pressable>
      {open ? (
        <View className="gap-1 rounded-xl bg-foreground/5 px-3 py-2">
          {view.rows.map((row) => (
            <Text
              key={row.harness}
              className="text-xs text-foreground"
              style={{ fontVariant: ["tabular-nums"] }}
            >
              {row.text}
            </Text>
          ))}
          {view.footer === null ? null : (
            <Text className="text-[11px] text-foreground-muted/80">{view.footer}</Text>
          )}
        </View>
      ) : null}
    </View>
  );
}
