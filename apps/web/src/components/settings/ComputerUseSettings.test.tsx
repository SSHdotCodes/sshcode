// @vitest-environment jsdom
import { EnvironmentId, type ComputerUseStatus } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const envId = EnvironmentId.make("primary");
const baseStatus: ComputerUseStatus = {
  enabled: true,
  supported: true,
  paused: false,
  blockedAppIds: [],
  owner: null,
  queued: [],
  driver: {
    platform: "darwin",
    installed: true,
    accessibility: "granted",
    screenRecording: "granted",
    reason: null,
  },
};

const state = vi.hoisted(() => ({
  queryData: null as ComputerUseStatus | null,
  queryError: null as string | null,
  queryPending: false,
  queryRefresh: vi.fn(),
  commands: {
    updateSettings: vi.fn(),
    refresh: vi.fn(),
    setup: vi.fn(),
    stop: vi.fn(),
    resume: vi.fn(),
  },
}));

vi.mock("@effect/atom-react", () => ({ useAtomValue: () => true }));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({
    data: state.queryData,
    error: state.queryError,
    isPending: state.queryPending,
    refresh: state.queryRefresh,
  }),
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    updateSettings: Object.assign(() => "updateSettings", { permissionAtom: () => null }),
  },
  computerUseEnvironment: {
    state: () => "state",
    refresh: Object.assign(() => "refresh", { permissionAtom: () => null }),
    setup: Object.assign(() => "setup", { permissionAtom: () => null }),
    stop: Object.assign(() => "stop", { permissionAtom: () => null }),
    resume: Object.assign(() => "resume", { permissionAtom: () => null }),
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (cmd: () => keyof typeof state.commands) => state.commands[cmd()],
}));
vi.mock("./SettingsScopeContext", () => ({
  useSettingsScope: () => ({
    scope: { kind: "all" },
    environment: {
      environmentId: envId,
      serverConfig: {
        computerUse: true,
        settings: { computerUse: { enabled: true, blockedAppIds: [] } },
      },
    },
  }),
}));
vi.mock("./settingsLayout", () => ({
  SettingsPageContainer: ({ children }: { children?: ReactNode }) => <main>{children}</main>,
  SettingsSection: ({
    title,
    headerAction,
    children,
  }: {
    title?: string;
    headerAction?: ReactNode;
    children?: ReactNode;
  }) => (
    <section>
      <h2>{title}</h2>
      {headerAction}
      {children}
    </section>
  ),
  SettingsRow: ({
    title,
    description,
    control,
    children,
  }: {
    title?: string;
    description?: ReactNode;
    control?: ReactNode;
    children?: ReactNode;
  }) => (
    <div>
      <span>{title}</span>
      <span>{description}</span>
      {control}
      {children}
    </div>
  ),
}));

import { ComputerUseSettingsPanel } from "./ComputerUseSettings";

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.queryData = baseStatus;
  state.queryError = null;
  state.queryPending = false;
  state.queryRefresh.mockReset();
  for (const fn of Object.values(state.commands)) {
    fn.mockReset();
    fn.mockResolvedValue(AsyncResult.success(baseStatus));
  }
});

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe("ComputerUseSettingsPanel", () => {
  it("reports an error when Take control is interrupted instead of failing silently", async () => {
    state.commands.stop.mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt(0)));
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);

    await act(async () => root.render(<ComputerUseSettingsPanel />));
    const takeControlBtn = [...host.querySelectorAll("button")].find(
      (b) => b.textContent === "Take control",
    )!;
    await act(async () => takeControlBtn.click());

    expect(host.querySelector('[role="alert"]')?.textContent).toContain("interrupted");
    await act(async () => root.unmount());
  });

  it("clears the initial load error banner once Try again succeeds", async () => {
    state.queryData = null;
    state.queryError = "Server unreachable";
    state.commands.refresh.mockResolvedValueOnce(AsyncResult.success(baseStatus));
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);

    await act(async () => root.render(<ComputerUseSettingsPanel />));
    expect(host.textContent).toContain("Could not load computer-use status");

    const retryBtn = [...host.querySelectorAll("button")].find(
      (b) => b.textContent === "Try again",
    )!;
    await act(async () => retryBtn.click());

    expect(host.textContent).not.toContain("Could not load computer-use status");
    expect(state.queryRefresh).toHaveBeenCalled();
    await act(async () => root.unmount());
  });

  it("still says that a status on screen can no longer be read", async () => {
    state.queryError = "Server unreachable";
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    state.commands.refresh.mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("Offline"))));
    await act(async () => root.render(<ComputerUseSettingsPanel />));
    expect(host.textContent).toContain("Could not load computer-use status");

    state.commands.refresh.mockResolvedValue(AsyncResult.success({ ...baseStatus }));
    await act(async () =>
      [...host.querySelectorAll("button")].find((b) => b.textContent === "Try again")!.click(),
    );
    expect(host.textContent).not.toContain("Could not load computer-use status");
    await act(async () => root.unmount());
  });
});
