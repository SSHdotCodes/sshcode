// @vitest-environment jsdom
import { act, useImperativeHandle, type Ref } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import type { PreviewStreamRef } from "./PreviewStreamWebView";

type Command = Parameters<PreviewStreamRef["command"]>[0];
const observed = vi.hoisted(() => ({
  commands: [] as unknown[],
  type: (_text: string) => {},
  submit: () => {},
}));
vi.mock("react-native", () => ({
  ActivityIndicator: () => null,
  Alert: { alert: () => {} },
  AppState: { currentState: "active", addEventListener: () => ({ remove: () => {} }) },
  Platform: { OS: "ios" },
  TextInput: (props: { onChangeText: (text: string) => void; onSubmitEditing: () => void }) => {
    observed.type = props.onChangeText;
    observed.submit = props.onSubmitEditing;
    return null;
  },
  View: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@react-navigation/native", () => ({
  useIsFocused: () => true,
  useNavigation: () => ({ goBack: () => {} }),
}));
vi.mock("@react-navigation/native-stack", () => ({
  createNativeStackNavigator: () => ({
    Navigator: ({ children }: { children: React.ReactNode }) => children,
    Screen: ({ children }: { children: () => React.ReactNode }) => children(),
  }),
}));
vi.mock("../../components/ControlPill", () => ({ ControlPill: () => null }));
vi.mock("../../components/ScreenHeader", () => ({ ScreenHeader: () => null }));
vi.mock("../../native/StackHeader", () => {
  const NativeHeaderToolbar = () => null;
  return { NativeHeaderToolbar };
});
vi.mock("../../state/preview", () => ({
  useThreadServerBrowserTabs: () => ({
    loaded: true,
    tabs: [{ tabId: "tab", navStatus: { _tag: "Idle" }, canGoBack: false, canGoForward: false }],
  }),
}));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeVariables: {} }),
}));
vi.mock("./BrowserTabMenu", () => ({ BrowserTabMenu: () => null }));
vi.mock("./PreviewStreamWebView", () => ({
  PreviewStreamWebView: ({ ref }: { ref: Ref<PreviewStreamRef> }) => {
    useImperativeHandle(ref, () => ({
      command: (command: Command) => void observed.commands.push(command),
      togglePictureInPicture: () => {},
    }));
    return null;
  },
}));
import { BrowserPreviewRouteScreen } from "./BrowserPreviewRouteScreen";

it("searches the web for words typed as an address, like the Mac app", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  const params = { environmentId: "mac", threadId: "thread" };
  try {
    await act(async () => root.render(<BrowserPreviewRouteScreen route={{ params } as never} />));
    for (const text of ["weather berlin", "weather", "localhost:5173"]) {
      await act(async () => observed.type(text));
      await act(async () => observed.submit());
    }
    expect(observed.commands).toEqual([
      { type: "navigate", url: "https://duckduckgo.com/?q=weather%20berlin" },
      { type: "navigate", url: "https://duckduckgo.com/?q=weather" },
      { type: "navigate", url: "http://localhost:5173/" },
    ]);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
