// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

const h = vi.hoisted(() => {
  const computer = (label: string, phase: string) => ({
    environmentId: label,
    label,
    entry: { enabled: true },
    connection: { phase },
  });
  return {
    pathname: "",
    environments: [
      computer("Workstation", "connected"),
      computer("Laptop", "connected"),
      computer("Basement", "error"),
    ],
  };
});
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<object>()),
  useLocation: () => h.pathname,
}));
vi.mock("../../hooks/usePrivacyMode", () => import("../../test/namesShown"));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ environments: h.environments }),
}));
vi.mock("./SettingsScopeContext", () => ({
  useOptionalSettingsScope: () => ({
    search: {},
    scope: { kind: "global" },
    singleEnvironment: false,
    groups: [],
    environments: h.environments,
    connectedEnvironments: h.environments.slice(0, 2),
    selectScope: () => {},
  }),
}));

import { SettingsScopeSentence } from "./SettingsScopeSentence";

afterEach(() => vi.unstubAllGlobals());

it("names computers a change does not reach, except where the page changes nothing on them", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const textOn = async (pathname: string) => {
    h.pathname = pathname;
    const host = document.createElement("div");
    const root = createRoot(host);
    await act(async () => root.render(<SettingsScopeSentence />));
    const text = host.textContent;
    await act(async () => root.unmount());
    return text;
  };
  expect(await textOn("/settings/general")).toContain("not changed now: Basement");
  // Both list the computers that are away themselves.
  expect(await textOn("/settings/archived")).not.toContain("Basement");
  expect(await textOn("/settings/scheduled-tasks")).not.toContain("Basement");
});
