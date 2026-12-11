// @vitest-environment jsdom
import type {
  DesktopBridge,
  DesktopUpdateActionResult,
  DesktopUpdateState,
  ServerConfig,
} from "@t3tools/contracts";
import { EnvironmentId } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { APP_VERSION } from "~/branding";

const desktopUpdateMock = vi.hoisted(() => ({
  state: null as DesktopUpdateState | null,
}));
const localApiMock = vi.hoisted(() => ({
  confirm: vi.fn<(message: string) => Promise<boolean>>(async () => true),
}));

vi.mock("~/state/desktopUpdate", () => ({
  useDesktopUpdateState: () => desktopUpdateMock.state,
}));

vi.mock("~/localApi", () => ({
  ensureLocalApi: () => ({
    dialogs: { confirm: localApiMock.confirm },
  }),
}));

vi.mock("./settingsLayout", async () => {
  const React = await import("react");
  return {
    SettingsRow: ({
      title,
      description,
      control,
    }: {
      readonly title: ReactNode;
      readonly description?: ReactNode;
      readonly control?: ReactNode;
    }) =>
      React.createElement(
        "div",
        { "data-testid": "settings-row" },
        React.createElement("h2", null, title),
        React.createElement("div", { "data-testid": "settings-description" }, description),
        React.createElement("div", { "data-testid": "settings-control" }, control),
      ),
  };
});

vi.mock("../ServerUpdateAction", async () => {
  const React = await import("react");
  return {
    ServerUpdateAction: ({ label }: { readonly label?: string }) =>
      React.createElement("button", { type: "button" }, label ?? "Update"),
    ServerUpdateProgress: ({ state }: { readonly state: { readonly status: string } }) =>
      React.createElement("div", null, `Server update ${state.status}`),
  };
});

import { LocalVersionSettingsRow } from "./LocalVersionSettingsRow";

const environmentId = EnvironmentId.make("primary");

const baseUpdateState: DesktopUpdateState = {
  enabled: true,
  status: "idle",
  channel: "latest",
  currentVersion: APP_VERSION,
  hostArch: "arm64",
  appArch: "arm64",
  runningUnderArm64Translation: false,
  availableVersion: null,
  downloadedVersion: null,
  releaseNotes: [],
  omittedReleaseCount: 0,
  downloadPercent: null,
  checkedAt: null,
  message: null,
  errorContext: null,
  canRetry: false,
};

function serverConfig(): Pick<ServerConfig, "environment"> {
  return {
    environment: {
      environmentId,
      label: "This machine",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: APP_VERSION,
      capabilities: {
        repositoryIdentity: true,
        serverSelfUpdate: "desktop-managed",
        desktopAppUpdate: true,
      },
    },
  };
}

let container: HTMLDivElement;
let root: Root;

function renderRow() {
  act(() =>
    root.render(
      <LocalVersionSettingsRow
        environmentId={environmentId}
        serverConfig={serverConfig()}
        serverLabel="This machine server"
        displayUrl="http://127.0.0.1:3873/"
        serverUpdateState={{ status: "idle" }}
      />,
    ),
  );
  return container;
}

function buttonWithText(text: string): HTMLButtonElement | null {
  return (
    [...container.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === text,
    ) ?? null
  );
}

function updateActionResult(
  state: DesktopUpdateState,
  completed: boolean,
): DesktopUpdateActionResult {
  return { accepted: true, completed, state };
}

function installBridge(overrides: Partial<DesktopBridge>): void {
  window.desktopBridge = {
    downloadUpdate: vi.fn(),
    installUpdate: vi.fn(),
    checkForUpdate: vi.fn(),
    ...overrides,
  } as unknown as DesktopBridge;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  desktopUpdateMock.state = null;
  localApiMock.confirm.mockClear();
  localApiMock.confirm.mockResolvedValue(true);
  installBridge({});
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  delete window.desktopBridge;
  vi.unstubAllGlobals();
});

describe("LocalVersionSettingsRow desktop updater status", () => {
  it("uses the desktop updater's available update instead of claiming the server is up to date", () => {
    desktopUpdateMock.state = {
      ...baseUpdateState,
      status: "available",
      availableVersion: "0.3.3",
    };

    const row = renderRow();

    expect(row.textContent).toContain("Update 0.3.3 available");
    expect(buttonWithText("Download")).not.toBeNull();
    expect(row.textContent).not.toContain("Up to date");
  });

  it("uses the desktop updater's downloaded update instead of claiming the server is up to date", () => {
    desktopUpdateMock.state = {
      ...baseUpdateState,
      status: "downloaded",
      availableVersion: "0.3.3",
      downloadedVersion: "0.3.3",
      downloadPercent: 100,
    };

    const row = renderRow();

    expect(buttonWithText("Restart to install 0.3.3")).not.toBeNull();
    expect(row.textContent).not.toContain("Up to date");
  });

  it("shows the downloading version", () => {
    desktopUpdateMock.state = {
      ...baseUpdateState,
      status: "downloading",
      availableVersion: "0.3.3",
      downloadPercent: 42,
    };

    const row = renderRow();

    expect(row.textContent).toContain("Downloading 0.3.3…");
    expect(row.textContent).not.toContain("Up to date");
  });

  it("says up to date only after the desktop updater reports no newer version", () => {
    desktopUpdateMock.state = {
      ...baseUpdateState,
      status: "up-to-date",
    };

    const row = renderRow();

    expect(row.textContent).toContain("Up to date");
    expect(buttonWithText("Download")).toBeNull();
  });

  it("keeps the server version row when the build has no update feed", () => {
    desktopUpdateMock.state = {
      ...baseUpdateState,
      enabled: false,
      status: "disabled",
    };

    const row = renderRow();

    expect(row.textContent).toContain("Up to date");
    expect(row.textContent).not.toContain("Updates unavailable");
    expect(row.textContent).not.toContain("Checking for updates…");
  });

  it("does not say up to date before the first updater check finishes", () => {
    for (const status of ["idle", "checking"] as const) {
      desktopUpdateMock.state = { ...baseUpdateState, status };
      const row = renderRow();
      expect(row.textContent).toContain("Checking for updates…");
      expect(row.textContent).not.toContain("Up to date");
    }
  });

  it("shows updater errors with a retry action", () => {
    desktopUpdateMock.state = {
      ...baseUpdateState,
      status: "error",
      errorContext: "check",
      message: "Network unavailable",
      canRetry: true,
    };

    const row = renderRow();

    expect(row.textContent).toContain("Network unavailable");
    expect(buttonWithText("Try again")).not.toBeNull();
    expect(row.textContent).not.toContain("Up to date");
  });

  it.each([
    {
      label: "download",
      state: {
        status: "available",
        availableVersion: "0.3.3",
        errorContext: "download",
        message: "Not enough disk space",
        canRetry: true,
      },
    },
    {
      label: "install",
      state: {
        status: "downloaded",
        availableVersion: "0.3.3",
        downloadedVersion: "0.3.3",
        errorContext: "install",
        message: "Move SSHCode to Applications to update",
        canRetry: true,
      },
    },
  ] as const)(
    "shows $label errors even when the updater keeps an actionable status",
    ({ state }) => {
      desktopUpdateMock.state = { ...baseUpdateState, ...state };

      const row = renderRow();

      expect(row.textContent).toContain(state.message);
      expect(buttonWithText("Try again")).not.toBeNull();
      expect(buttonWithText("Download")).toBeNull();
      expect(buttonWithText("Restart to install 0.3.3")).toBeNull();
    },
  );

  it("runs the same download action as the sidebar update control", () => {
    const available: DesktopUpdateState = {
      ...baseUpdateState,
      status: "available",
      availableVersion: "0.3.3",
    };
    const downloaded: DesktopUpdateState = {
      ...available,
      status: "downloaded",
      downloadedVersion: "0.3.3",
      downloadPercent: 100,
    };
    const downloadUpdate = vi.fn(async () => updateActionResult(downloaded, true));
    installBridge({ downloadUpdate });
    desktopUpdateMock.state = available;
    renderRow();

    act(() => buttonWithText("Download")?.click());

    expect(downloadUpdate).toHaveBeenCalledExactlyOnceWith();
  });

  it("runs the same confirmed install action as the sidebar update control", async () => {
    const downloaded: DesktopUpdateState = {
      ...baseUpdateState,
      status: "downloaded",
      availableVersion: "0.3.3",
      downloadedVersion: "0.3.3",
      downloadPercent: 100,
    };
    const installUpdate = vi.fn(async () => updateActionResult(downloaded, false));
    installBridge({ installUpdate });
    desktopUpdateMock.state = downloaded;
    renderRow();

    act(() => buttonWithText("Restart to install 0.3.3")?.click());

    await vi.waitFor(() => expect(installUpdate).toHaveBeenCalledExactlyOnceWith());
    expect(localApiMock.confirm).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("Install update 0.3.3 and restart SSHCode?"),
    );
  });

  it("runs the same check action as the sidebar update control after an updater error", async () => {
    const failed: DesktopUpdateState = {
      ...baseUpdateState,
      status: "error",
      errorContext: "check",
      message: "Network unavailable",
      canRetry: true,
    };
    const checkForUpdate = vi.fn(async () => ({
      checked: true,
      state: { ...baseUpdateState, status: "up-to-date" as const },
    }));
    installBridge({ checkForUpdate });
    desktopUpdateMock.state = failed;
    renderRow();

    act(() => buttonWithText("Try again")?.click());

    await vi.waitFor(() => expect(checkForUpdate).toHaveBeenCalledExactlyOnceWith());
  });

  it("keeps the server-version behavior when there is no desktop bridge", () => {
    delete window.desktopBridge;
    desktopUpdateMock.state = {
      ...baseUpdateState,
      status: "available",
      availableVersion: "0.3.3",
    };

    const row = renderRow();

    expect(row.textContent).toContain("Up to date");
    expect(row.textContent).not.toContain("Update 0.3.3 available");
  });
});
