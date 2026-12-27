// @vitest-environment jsdom
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { makeThreadFixture, makeThreadProjectionFixture } from "../test-fixtures";
import ChatView from "./ChatView";
import { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";

const thread = makeThreadFixture();
// The panel's tabs draw themselves; this is about which one closes.
vi.mock("./RightPanelTabs", () => ({ RightPanelTabs: () => null }));
vi.mock("./chat/ChatHeader", () => ({ ChatHeader: () => null }));
vi.mock("./chat/ChatComposer", () => ({ ChatComposer: () => null }));
const detail = { projection: makeThreadProjectionFixture() };
const bootstrap = { shell: thread, detailRef: null };
vi.mock("../state/entities", async (load) => ({
  ...(await load<typeof import("../state/entities")>()),
  useThreadBootstrap: () => bootstrap,
  useThreadProjection: () => detail,
  useThreadStatus: () => "live",
}));

const router = createRouter({
  routeTree: createRootRoute(),
  history: createMemoryHistory({ initialEntries: ["/"] }),
});
let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("closes the panel's tab when a focused desktop page hands Cmd+W back", async () => {
  let menuAction = (_action: string) => {};
  vi.stubGlobal("desktopBridge", {
    onMenuAction: (listener: typeof menuAction) => {
      const before = menuAction;
      menuAction = (action) => {
        before(action);
        listener(action);
      };
      return () => {};
    },
  });
  const ref = scopeThreadRef(thread.environmentId, thread.id);
  await act(async () =>
    root.render(
      <RouterContextProvider router={router}>
        <ChatView routeKind="server" environmentId={thread.environmentId} threadId={thread.id} />
      </RouterContextProvider>,
    ),
  );
  const tabs = () =>
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref).surfaces.map(
      ({ kind }) => kind,
    );
  await act(async () => {
    useRightPanelStore.getState().open(ref, "files");
    useRightPanelStore.getState().open(ref, "diff");
  });
  expect(tabs()).toEqual(["files", "diff"]);
  await act(async () => menuAction("rightPanel.close"));
  expect(tabs()).toEqual(["files"]);
});
