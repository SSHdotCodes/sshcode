// @vitest-environment jsdom
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { getRouter } from "../../router";

vi.mock("../../routeTree.gen", async () => {
  const { createRootRoute, createRoute } = await import("@tanstack/react-router");
  const { SidebarQuickLinks } = await import("./SidebarQuickLinks");
  const root = createRootRoute({ component: SidebarQuickLinks });
  return {
    routeTree: root.addChildren(
      ["/", "/overview", "/notes", "/workflows"].map((path) =>
        createRoute({ getParentRoute: () => root, path }),
      ),
    ),
  };
});
vi.mock("../../hooks/useOverview", () => ({ useOverviewEnabled: () => [true] }));
vi.mock("../workflows/workflowsBeta", () => ({ useWorkflowsBeta: () => true }));
vi.mock("../HarnessMascot", () => ({ HarnessMascot: () => null }));
vi.mock("../ui/sidebar", () => ({ useSidebar: () => ({ isMobile: false }) }));

it("keeps the icon's tooltip through a link preload and dismisses it on navigation", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const router = getRouter(createMemoryHistory({ initialEntries: ["/"] }));
  const tip = () => document.querySelector('[data-slot="tooltip-popup"][data-open]')?.textContent;
  try {
    await act(() => root.render(<RouterProvider router={router} />));
    for (const page of ["Overview", "Notes", "Workflows"]) {
      const link = container.querySelector<HTMLAnchorElement>(`a[href="/${page.toLowerCase()}"]`)!;
      await act(() => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab" }));
        link.focus();
      });
      await act(() => vi.advanceTimersByTimeAsync(700));
      expect(tip()).toBe(page);
      expect(document.activeElement).toBe(link);
    }
    await act(() => router.navigate({ to: "/notes" }));
    expect(tip()).toBeUndefined();
  } finally {
    await act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
