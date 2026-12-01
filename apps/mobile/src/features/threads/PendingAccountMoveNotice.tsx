import type { OrchestrationV2AppThread } from "@t3tools/contracts";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/AppText";

export function PendingAccountMoveNotice({
  move,
  canSwitch,
  onSwitch,
}: {
  readonly move: NonNullable<OrchestrationV2AppThread["pendingAccountMove"]>;
  readonly canSwitch: boolean;
  readonly onSwitch: () => void;
}) {
  return (
    <View className="flex-row items-center gap-2 px-4 pb-1">
      <Text
        accessibilityLiveRegion="polite"
        className="min-w-0 flex-1 text-sm text-foreground-muted"
      >
        Switches to {move.accountName}{" "}
        {move.waitingForCommand ? "when the running command finishes" : "after this step"}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ disabled: !canSwitch }}
        disabled={!canSwitch}
        hitSlop={8}
        onPress={onSwitch}
        className="py-2 active:opacity-60 disabled:opacity-50"
      >
        <Text className="text-sm font-medium text-foreground">Switch now</Text>
      </Pressable>
    </View>
  );
}
