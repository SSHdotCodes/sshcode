// @vitest-environment jsdom
import { EnvironmentId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const observed = vi.hoisted(() => ({
  encrypted: false,
  executions: 0,
  lastNavigation: null as null | ((request: { isTopFrame: boolean; url: string }) => boolean),
}));
vi.mock("../../state/session", () => ({
  usePreparedConnection: () =>
    observed.encrypted
      ? { _tag: "Some", value: { e2e: true, httpBaseUrl: "https://mac.e2e.invalid" } }
      : { _tag: "None" },
}));
vi.mock("react-native", () => ({
  Platform: { OS: "android" },
  View: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock("react-native-webview", () => ({
  WebView: (props: {
    javaScriptEnabled: boolean;
    onShouldStartLoadWithRequest: typeof observed.lastNavigation;
  }) => {
    if (props.javaScriptEnabled) observed.executions++;
    observed.lastNavigation = props.onShouldStartLoadWithRequest;
    return <div>preview</div>;
  },
}));
vi.mock("../../components/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/AppText", () => ({
  AppText: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
}));
vi.mock("./FilePreviewFeedback", () => ({ FilePreviewLoading: () => null }));
vi.mock("../../components/LoadingStrip", () => ({ LoadingStrip: () => null }));
import { WorkspaceFileWebPreview } from "./WorkspaceFileWebPreview";

it("keeps workspace scripts disabled until enabled and rejects top-frame navigation", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  observed.executions = 0;
  const host = document.createElement("div");
  const root = createRoot(host);
  const uri = "https://server.example/api/assets/signed/page.html";
  try {
    await act(async () => root.render(<WorkspaceFileWebPreview uri={uri} restrictNavigation />));
    expect(observed.executions).toBe(0);
    expect(observed.lastNavigation?.({ isTopFrame: true, url: uri })).toBe(true);
    expect(observed.lastNavigation?.({ isTopFrame: true, url: "https://attacker.example/" })).toBe(
      false,
    );
    await act(async () =>
      root.render(<WorkspaceFileWebPreview uri={uri} scriptsAllowed restrictNavigation />),
    );
    expect(observed.executions).toBe(1);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("never gives Android WebView an encrypted URL or an unrestricted local file", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  observed.lastNavigation = null;
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <WorkspaceFileWebPreview uri="https://mac.e2e.invalid/api/assets/grant/report.html" />,
      ),
    );
    expect(host.textContent).toMatch(/Android/);
    expect(observed.lastNavigation).toBeNull();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("withdraws a retained real-host preview as soon as the same environment has an encrypted route", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const render = () =>
    root.render(
      <WorkspaceFileWebPreview
        environmentId={EnvironmentId.make("mac")}
        uri="https://mac.example/api/assets/grant/site.html"
      />,
    );
  try {
    await act(async () => render());
    expect(host.textContent).toContain("preview");
    observed.encrypted = true;
    await act(async () => render());
    expect(host.textContent).not.toBe("preview");
  } finally {
    observed.encrypted = false;
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
