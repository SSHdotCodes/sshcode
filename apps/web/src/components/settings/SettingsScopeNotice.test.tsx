// @vitest-environment jsdom
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { retainSettingsScope, validateSettingsRouteSearch } from "./settingsScopeNavigation";
import { SettingsScopeNotice } from "./SettingsScopeNotice";

vi.mock("../../hooks/usePrivacyMode", () => import("../../test/namesShown"));
vi.mock("../../state/environments", () => ({ useEnvironments: () => ({ environments: [] }) }));
vi.mock("./SettingsScopeContext", () => ({
  useSettingsScope: () => ({ search: { project: "project" } }),
}));
vi.mock("./useSettingsProjectGroups", () => ({ useSettingsProjectGroups: () => [] }));
vi.mock("./settingsLayout", () => ({
  SettingsPageContainer: ({ children }: { children: ReactNode }) => children,
}));

it("Open all computers leaves the selected checkout and keeps the search destination", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const rootRoute = createRootRoute();
  const settings = createRoute({
    getParentRoute: () => rootRoute,
    path: "settings",
    validateSearch: validateSettingsRouteSearch,
    search: { middlewares: [retainSettingsScope] },
  });
  const page = createRoute({
    getParentRoute: () => settings,
    path: "source-control",
    component: () => (
      <SettingsScopeNotice target="all" targetId="git-fetch-interval">
        Choose a computer.
      </SettingsScopeNotice>
    ),
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([settings.addChildren([page])]),
    history: createMemoryHistory({
      initialEntries: [
        "/settings/source-control?project=project&machine=one&checkout=folder#git-fetch-interval",
      ],
    }),
  });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await router.load();
    await act(async () => root.render(<RouterProvider router={router} />));
    expect(router.state.location.search).toHaveProperty("checkout");
    const button = [...host.querySelectorAll("button")].find(
      (item) => item.textContent === "Open all computers",
    )!;
    await act(async () => button.click());
    expect(router.state.location.href).toBe("/settings/source-control#git-fetch-interval");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
