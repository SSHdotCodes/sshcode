import { HeaderHeightContext } from "@react-navigation/elements";
import { useMemo, useState, type ReactNode } from "react";
import { View } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { NativeColumnLayoutMetricsContext, useNativeLayoutMetrics } from "./native-layout-metrics";
import {
  compactColumnPadding,
  insetColumnMetrics,
  type NativeLayoutMetrics,
} from "../lib/reserved-regions";
import { NativeLayoutObserver } from "./NativeLayoutObserver";

export function NativeColumnContent(props: {
  readonly children: ReactNode;
  readonly primary?: boolean;
  readonly chat?: boolean;
  readonly insetHorizontally?: boolean;
}) {
  const [metrics, setMetrics] = useState<NativeLayoutMetrics | null>(null);
  const window = useNativeLayoutMetrics();
  const inset = props.insetHorizontally !== false;
  const padding = props.chat && inset ? compactColumnPadding(window) : undefined;
  const body = useMemo(
    () => (props.chat && inset ? insetColumnMetrics(metrics) : metrics),
    [props.chat, inset, metrics],
  );
  return (
    <View className={props.primary ? "flex-1 bg-drawer" : "flex-1 bg-screen"}>
      <SafeAreaProvider style={{ flex: 1 }}>
        <SafeAreaView
          edges={!inset || padding ? [] : ["left", "right"]}
          style={[{ flex: 1 }, padding]}
        >
          {/* Observe the inset body. UIKit can reserve other columns in its safe area. */}
          <View style={{ flex: 1 }}>
            <NativeLayoutObserver onChange={setMetrics} />
            <NativeColumnLayoutMetricsContext value={body}>
              <HeaderHeightContext value={metrics?.safeArea.top ?? undefined}>
                {props.children}
              </HeaderHeightContext>
            </NativeColumnLayoutMetricsContext>
          </View>
        </SafeAreaView>
      </SafeAreaProvider>
    </View>
  );
}
