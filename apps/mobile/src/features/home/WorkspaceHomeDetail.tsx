import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { HomeInsights } from "./HomeInsights";
import { HomeSky } from "./HomeSky";

/**
 * Home beside the chat list sidebar on an iPhone wide enough for one (the unfolded iPhone
 * Duo): the home sky and the Insights cards instead of an empty pane. The column runs under
 * side strips, so the sky reaches the screen's edge while the cards keep to the safe area.
 */
export function WorkspaceHomeDetail() {
  const insets = useSafeAreaInsets();
  return (
    <View className="flex-1 bg-screen">
      <HomeSky top={-8} />
      <ScrollView
        contentInsetAdjustmentBehavior="never"
        automaticallyAdjustsScrollIndicatorInsets
        contentContainerStyle={{
          paddingTop: insets.top,
          paddingBottom: insets.bottom + 24,
          paddingLeft: insets.left,
          paddingRight: insets.right,
        }}
        showsVerticalScrollIndicator={false}
      >
        <HomeInsights revealed />
      </ScrollView>
    </View>
  );
}
