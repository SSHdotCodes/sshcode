import { View } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { cn } from "../../lib/cn";
import type { subagentInlineDetails } from "./subagent-card-presentation";

export function SubagentInlinePanel(props: {
  readonly details: NonNullable<ReturnType<typeof subagentInlineDetails>>;
}) {
  const { prompt, output, label, empty } = props.details;
  return (
    <View className="mt-2 gap-2 border-t border-border-subtle pt-2 ps-9">
      {prompt !== null ? (
        <View>
          <Text className="text-xs font-t3-medium text-foreground-muted">Task</Text>
          <Text selectable className="text-sm text-foreground">
            {prompt}
          </Text>
        </View>
      ) : null}
      <View>
        <Text className="text-xs font-t3-medium text-foreground-muted">{label}</Text>
        <Text
          selectable
          className={cn("text-sm", output === null ? "text-foreground-muted" : "text-foreground")}
        >
          {output ?? empty}
        </Text>
      </View>
    </View>
  );
}
