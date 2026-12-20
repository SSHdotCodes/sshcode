import {
  TAKE_OVER_SUBAGENTS_LABEL,
  subagentTakeoverSourceDetail,
} from "@t3tools/client-runtime/state/subagent-takeover";
import { Platform, ScrollView } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppSheet } from "../../components/AppSheet";
import { AppText as Text } from "../../components/AppText";
import { ListRowLayout } from "../../components/ListRowLayout";
import { ListSection } from "../../components/ListSection";
import { RowPressable } from "../../components/RowPressable";
import { SUBAGENT_TAKEOVER_MESSAGE, type SubagentTakeoverPicker } from "./useSubagentTakeover";

/** Android's "Take over subagents" picker: every chat with subagents, most recent first. */
export function SubagentTakeoverSheet({ picker }: { readonly picker: SubagentTakeoverPicker }) {
  const insets = useSafeAreaInsets();
  return (
    <AppSheet title={TAKE_OVER_SUBAGENTS_LABEL} onClose={picker.onClose}>
      <ScrollView
        contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
        contentContainerStyle={{
          paddingHorizontal: 20,
          paddingTop: 12,
          gap: 12,
          paddingBottom: Math.max(20, insets.bottom),
        }}
      >
        <Text className="px-2 text-sm text-foreground-muted">{SUBAGENT_TAKEOVER_MESSAGE}</Text>
        <ListSection separated>
          {picker.sources.map((source) => {
            const detail = subagentTakeoverSourceDetail(source.count);
            return (
              <RowPressable
                key={source.threadId}
                accessibilityRole="button"
                accessibilityLabel={`${source.title}, ${detail}`}
                onPress={() => picker.onPick(source)}
                className="bg-grouped-card"
              >
                <ListRowLayout label={source.title} description={detail} />
              </RowPressable>
            );
          })}
        </ListSection>
      </ScrollView>
    </AppSheet>
  );
}
