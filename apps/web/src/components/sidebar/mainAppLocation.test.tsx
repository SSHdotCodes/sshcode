// @vitest-environment jsdom
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { MainAppLocationTracker, useNavigateToMainApp } from "./mainAppLocation";

afterEach(() => vi.unstubAllGlobals());

it("leaves Settings for the chat, not for the year story opened from Settings", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  function Shell() {
    const leaveSettings = useNavigateToMainApp();
    return (
      <button onClick={() => void leaveSettings()}>
        <MainAppLocationTracker />
      </button>
    );
  }
  const rootRoute = createRootRoute({ component: Shell });
  const history = createMemoryHistory({ initialEntries: ["/desk/chat"] });
  const router = createRouter({
    routeTree: rootRoute.addChildren([
      createRoute({ getParentRoute: () => rootRoute, path: "/$" }),
    ]),
    history,
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<RouterProvider router={router as never} />));

  await act(async () => history.push("/settings/fun"));
  await act(async () => history.push("/wrapped"));
  await act(async () => history.back());
  expect(router.state.location.pathname).toBe("/settings/fun");

  await act(async () => host.querySelector("button")!.click());
  expect(router.state.location.pathname).toBe("/desk/chat");
  await act(async () => root.unmount());
  host.remove();
});
