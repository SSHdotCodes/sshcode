import { useAtomValue } from "@effect/atom-react";
import { draftConflictAtom } from "@t3tools/client-runtime/state/composer-sync";
import { Pressable, View } from "react-native";
import { usePrivacyMode } from "../state/use-privacy-mode";
import { AppText as Text } from "./AppText";

export function DraftConflict({ draftKey }: { draftKey: string }) {
  const conflict = useAtomValue(draftConflictAtom(draftKey));
  const privateMode = usePrivacyMode();
  if (!conflict || privateMode) return null;
  return (
    <View
      accessibilityLiveRegion="polite"
      className="mb-1 rounded-2xl border border-border bg-screen px-3 pt-2"
    >
      <Text className="text-sm font-t3-medium text-foreground">
        {conflict.other ? "Another device edited this draft" : "Draft cleared on another device"}
      </Text>
      {conflict.other ? (
        <Text numberOfLines={2} className="text-xs text-foreground-muted">
          {conflict.other}
        </Text>
      ) : null}
      <View className="flex-row items-center justify-end gap-5">
        <Pressable
          accessibilityRole="button"
          className="min-h-11 justify-center"
          onPress={() => conflict.choose("mine")}
        >
          <Text className="text-sm font-t3-medium text-adaptive-blue-600-400">Keep mine</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          className="min-h-11 justify-center"
          onPress={() => conflict.choose("other")}
        >
          <Text className="text-sm font-t3-medium text-adaptive-blue-600-400">
            {conflict.other ? "Use other" : "Clear here"}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}
