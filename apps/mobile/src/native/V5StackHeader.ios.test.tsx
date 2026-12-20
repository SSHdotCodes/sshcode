// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

const capture = vi.hoisted(() => ({
  layout: { verticalBarEdge: "right", horizontalSizeClass: "compact", height: 678 },
  header: vi.fn((_props: unknown) => null),
}));
vi.mock("react-native", () => ({
  Platform: { OS: "ios", isPad: false },
  StyleSheet: {
    flatten: (style: unknown) => (Array.isArray(style) ? Object.assign({}, ...style) : style),
  },
}));
vi.mock("react-native-screens", () => ({
  Stack: { HeaderConfig: capture.header },
  SearchBar: () => null,
}));
vi.mock("../lib/useMobileNavigationTheme", () => ({
  useMobileNavigationTheme: () => ({ colors: { background: "#0d0d0d", card: "#252525" } }),
}));
vi.mock("./native-layout-metrics", () => ({ useNativeLayoutMetrics: () => capture.layout }));
import { V5StackHeader } from "./V5StackHeader.ios";

const root = createRoot(document.createElement("div"));
afterEach(() => {
  act(() => root.render(null));
  capture.header.mockClear();
  vi.unstubAllGlobals();
});

it.each(["compact", "regular"])(
  "matches each %s Duo title bar to its chat even with no toolbar items",
  (size) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    capture.layout.horizontalSizeClass = size;
    for (const color of ["#171717", "#222220", "#0d0d0d", "#faf9f5", undefined]) {
      const chat = color !== undefined;
      act(() =>
        root.render(
          <V5StackHeader
            canGoBack={true}
            chat={chat}
            options={{
              headerTransparent: true,
              headerStyle: { backgroundColor: "rgba(10,10,10,0.97)" },
              contentStyle: [
                { backgroundColor: "transparent" },
                { backgroundColor: color ?? "#ffffff" },
              ],
            }}
          />,
        ),
      );
      expect(capture.header.mock.calls.at(-1)?.[0]).toMatchObject({
        ios: {
          standardAppearance: { backgroundColor: color },
          scrollEdgeAppearance: { backgroundColor: color },
        },
      });
    }
  },
);
