import { Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { cn } from "../lib/cn";

/**
 * A screen's background color, run out under the column's side insets (the iPhone Duo's
 * side strip) so a harness theme's color reaches the edge. Place it first in a screen
 * whose own color differs from the column's, such as a harness-themed sheet.
 */
export function SideStripBackground(props: { readonly className: string }) {
  const insets = useSafeAreaInsets();
  if (Platform.OS !== "ios" || (insets.left === 0 && insets.right === 0)) return null;
  return (
    <View
      pointerEvents="none"
      className={cn("absolute inset-y-0", props.className)}
      style={{ left: -insets.left, right: -insets.right }}
    />
  );
}
