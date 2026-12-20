import { markLoad } from "@t3tools/client-runtime/load-marks";
import { requireNativeView, requireOptionalNativeModule } from "expo";
import { useState } from "react";
import { StyleSheet, type NativeSyntheticEvent, type ViewProps } from "react-native";

import {
  verticalBarClearance,
  type VerticalBarReading,
  type VerticalBarScreen,
} from "../../native/verticalBar";
import { WorkspaceStatusAccessory } from "./WorkspaceStatusAccessory";

interface ObserverProps extends ViewProps {
  readonly onBarChange: (event: NativeSyntheticEvent<VerticalBarReading>) => void;
}

const controls = requireOptionalNativeModule<{
  readonly ViewPrototypes?: { readonly T3NativeControls_VerticalBar?: unknown };
}>("T3NativeControls");
const Observer = controls?.ViewPrototypes?.T3NativeControls_VerticalBar
  ? requireNativeView<ObserverProps>("T3NativeControls", "VerticalBar")
  : null;

// Keep geometry changes local. A changing Live Activity shouldn't invalidate
// every subscriber to the workspace safe area or either navigation tree.
export function WorkspaceSideBar(props: {
  readonly screen: VerticalBarScreen;
  readonly edge: "left" | "right";
  readonly height: number;
}) {
  const [reading, setReading] = useState<VerticalBarReading | null>(null);
  const top = verticalBarClearance(props.screen, reading);
  return (
    <>
      {Observer ? (
        <Observer
          style={StyleSheet.absoluteFill}
          pointerEvents="none"
          onBarChange={({ nativeEvent: { kind, bottom } }) => {
            markLoad("workspace.rail", { kind, bottom });
            setReading({ kind, bottom });
          }}
        />
      ) : null}
      <WorkspaceStatusAccessory
        strip={{ edge: props.edge, height: props.height, top }}
        hidden={false}
      />
    </>
  );
}
