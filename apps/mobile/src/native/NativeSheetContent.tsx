import type { ReactNode } from "react";
import { Platform } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";

/**
 * Reserve the sheet's own side bars without moving its native navigation chrome. A React
 * Native `Modal` is its own view hierarchy, so the app's safe-area provider does not reach it:
 * this one measures the sheet itself. That matters on iPads and on the folded iPhone Duo, an
 * iPhone-idiom device whose full-width sheets reach under the status capsule on the right.
 */
export function NativeSheetContent(props: { readonly children: ReactNode }) {
  if (Platform.OS !== "ios") return <>{props.children}</>;

  // A floating sheet can have different insets from the workspace underneath it.
  return (
    <SafeAreaProvider style={{ flex: 1 }}>
      <SafeAreaView edges={["left", "right"]} style={{ flex: 1 }}>
        {props.children}
      </SafeAreaView>
    </SafeAreaProvider>
  );
}
