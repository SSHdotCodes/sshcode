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
vi.mock("../ProjectFavicon", () => ({ ProjectFavicon: () => null }));
const projectGroupsState = vi.hoisted(() => ({ empty: false }));
vi.mock("./useSettingsProjectGroups", () => ({
  useSettingsProjectGroups: () =>
    projectGroupsState.empty
      ? []
      : [
          {
            displayName: "Dashboard",
            projectKey: "project",
            memberProjects: [
              {
                environmentId: "two",
                environmentLabel: "Studio",
                physicalProjectKey: "folder-2",
                workspaceRoot: "/work/widgets",
              },
              {
                environmentId: "three",
                environmentLabel: "Notebook",
                physicalProjectKey: "folder-3",
                workspaceRoot: "/work/charts",
              },
            ],
          },
        ],
}));
vi.mock("./settingsLayout", () => ({
  SettingsPageContainer: ({ children }: { children: ReactNode }) => children,
}));

it.each(["all", "project", "checkout"] as const)(
  "switches to %s from a checkout and keeps the search destination",
  async (target) => {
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
        <SettingsScopeNotice target={target} targetId="git-fetch-interval">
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
      if (target === "checkout") {
        const checkout = [...host.querySelectorAll("button")].find((item) =>
          item.textContent?.includes("/work/charts"),
        );
        expect(checkout?.textContent).toContain("Notebook");
        expect(checkout?.textContent).not.toContain("/work/widgets");
        await act(async () => checkout!.click());
        expect(router.state.location.search).toMatchObject({
          project: "project",
          machine: "three",
          checkout: "folder-3",
        });
        expect(router.state.location.hash).toBe("git-fetch-interval");
        return;
      }
      if (target === "project") {
        const project = [...host.querySelectorAll("button")].find((item) =>
          item.textContent?.includes("/work/widgets"),
        );
        expect(project?.textContent).toContain("Dashboard");
        expect(project?.textContent).toContain("/work/charts");
        await act(async () => project!.click());
        expect(router.state.location.href).toBe(
          "/settings/source-control?project=project#git-fetch-interval",
        );
        return;
      }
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
  },
);

it("omits the bordered list when there are no projects to pick", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  projectGroupsState.empty = true;
  const rootRoute = createRootRoute();
  const settings = createRoute({
    getParentRoute: () => rootRoute,
    path: "settings",
    validateSearch: validateSettingsRouteSearch,
    search: { middlewares: [retainSettingsScope] },
  });
  const page = createRoute({
    getParentRoute: () => settings,
    path: "projects",
    component: () => <SettingsScopeNotice target="project">Manage a project.</SettingsScopeNotice>,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([settings.addChildren([page])]),
    history: createMemoryHistory({ initialEntries: ["/settings/projects"] }),
  });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await router.load();
    await act(async () => root.render(<RouterProvider router={router} />));
    expect(host.querySelector("ul")).toBeNull();
  } finally {
    projectGroupsState.empty = false;
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
