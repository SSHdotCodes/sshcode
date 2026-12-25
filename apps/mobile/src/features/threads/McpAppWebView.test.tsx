// @vitest-environment jsdom
import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const observed = vi.hoisted(() => ({
  asset: { _tag: "Success", url: "https://server.example/app.html" } as
    | { _tag: "Success"; url: string }
    | { _tag: "Failure" },
  refreshes: 0,
  endProcess: undefined as (() => void) | undefined,
}));
vi.mock("react-native", () => ({
  Alert: { alert: () => {} },
  ActivityIndicator: () => null,
  Platform: { OS: "ios" },
  Pressable: (props: { children: React.ReactNode; onPress: () => void }) => (
    <button onClick={props.onPress}>{props.children}</button>
  ),
  View: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock("react-native-webview", () => ({
  WebView: (props: { onContentProcessDidTerminate: () => void }) => {
    observed.endProcess = props.onContentProcessDidTerminate;
    return <div>app page</div>;
  },
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({}) }));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({}) }));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "secret" }));
vi.mock("expo-constants", () => ({ default: {} }));
vi.mock("../../components/AppText", () => ({
  AppText: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../lib/attachmentDownload", () => ({}));
vi.mock("../../lib/openExternalUrl", () => ({}));
vi.mock("../../lib/htmlRenderTheme", () => ({
  mobileHtmlRenderTheme: () => ({ appearance: "dark", variables: {} }),
}));
vi.mock("../../state/assets", () => ({
  useAssetUrlState: () => observed.asset,
  useRefreshAssetUrl: () => async () => {
    observed.refreshes++;
  },
}));
vi.mock("../../state/entities", () => ({ useThreadShell: () => null }));
vi.mock("../../state/mcpApps", () => ({ mcpAppEnvironment: {} }));
vi.mock("../../state/orchestration", () => ({
  orchestrationEnvironment: { turnItem: () => null },
}));
vi.mock("../../state/query", () => ({ useEnvironmentQuery: () => ({}) }));
vi.mock("../../state/thread-outbox", () => ({}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => async () => ({ _tag: "Failure" }),
}));
vi.mock("../files/encryptedWebPreview", () => ({
  retainedPreviewUri: (current: string | null, next: string) => current ?? next,
}));
vi.mock("../files/useEncryptedWebPreview", () => ({
  MCP_LOAD_NOTICE: "",
  useEncryptedWebPreview: () => ({ kind: "plain" }),
}));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({}),
}));
import { ThreadMcpApp } from "./McpAppWebView";

const withApp = async (check: (host: HTMLElement) => Promise<void>) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <ThreadMcpApp
          environmentId={EnvironmentId.make("mac")}
          threadId={ThreadId.make("thread")}
          conversationThreadId={ThreadId.make("thread")}
          itemId={TurnItemId.make("item")}
          revision="1"
          app={{
            attachmentId: "page",
            server: "charts",
            tool: "show",
            resourceUri: "ui://charts/show",
          }}
          width={300}
        />,
      ),
    );
    await check(host);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
};

it("brings an app back after iOS took its page away twice", () =>
  withApp(async (host) => {
    // The first time it reloads by itself.
    await act(async () => observed.endProcess!());
    expect(host.textContent).toBe("app page");
    await act(async () => observed.endProcess!());
    expect(host.textContent).toContain("Unable to load the charts app");
    await act(async () => host.querySelector("button")!.click());
    expect(host.textContent).toBe("app page");
  }));

it("asks for the app again when its page could not be fetched", async () => {
  observed.asset = { _tag: "Failure" };
  await withApp(async (host) => {
    await act(async () => host.querySelector("button")!.click());
    expect(observed.refreshes).toBe(1);
  });
});
