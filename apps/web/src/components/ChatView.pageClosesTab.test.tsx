// @vitest-environment jsdom
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import { ThreadId } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { act, type Ref } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { makeThreadFixture, makeThreadProjectionFixture } from "../test-fixtures";
import ChatView from "./ChatView";
import { SplitChatSurface } from "./chat/SplitChatSurface";
import { dropThreadContext } from "./chat/threadContextDrag";
import { useSplitChatStore } from "../splitChatStore";
import { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";

const thread = makeThreadFixture();
// The panel's tabs draw themselves; this is about which one closes.
vi.mock("./RightPanelTabs", () => ({
  RightPanelTabs: ({ ref }: { ref: Ref<HTMLDivElement> }) => (
    <div ref={ref}>
      <div data-active-tab="true">
        <button data-right-panel-activate-tab>Files</button>
      </div>
      <input aria-label="Search files" />
    </div>
  ),
}));
vi.mock("./ThreadRouteView", () => ({
  ThreadRouteView: () => (
    <ChatView routeKind="server" environmentId={thread.environmentId} threadId={thread.id} />
  ),
}));
vi.mock("./chat/ChatHeader", () => ({ ChatHeader: () => null }));
vi.mock("./chat/ChatComposer", () => ({ ChatComposer: () => null }));
const detail = { projection: makeThreadProjectionFixture() };
const bootstrap = { shell: thread, detailRef: null };
vi.mock("../state/entities", async (load) => ({
  ...(await load<typeof import("../state/entities")>()),
  readThreadShell: () => thread,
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
  useRightPanelStore.setState(useRightPanelStore.getInitialState());
  useSplitChatStore.getState().close();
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

async function openSplitWithFiles() {
  const ref = scopeThreadRef(thread.environmentId, thread.id);
  useSplitChatStore
    .getState()
    .openBeside(ref, scopeThreadRef(thread.environmentId, ThreadId.make("other")));
  useRightPanelStore.getState().open(ref, "files");
  await act(async () =>
    root.render(
      <RouterContextProvider router={router}>
        <SplitChatSurface target={{ kind: "server", threadRef: ref }} />
      </RouterContextProvider>,
    ),
  );
  return ref;
}

it("lets the user restore a maximized panel while the chat panes are hidden", async () => {
  const ref = await openSplitWithFiles();
  await act(async () => useRightPanelStore.getState().setMaximized(ref, true));
  const restore = host.querySelector<HTMLButtonElement>(
    '[data-split-chat-dock] [aria-label="Restore panel size"]',
  );
  expect(restore).not.toBeNull();
  await act(async () => restore!.click());
  expect(
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref).maximized,
  ).not.toBe(true);
});

it("keeps the focused chat's panel mounted after closing a split", async () => {
  await openSplitWithFiles();
  const field = host.querySelector<HTMLInputElement>('[aria-label="Search files"]')!;
  field.value = "unfinished";
  field.focus();
  field.setSelectionRange(1, 4);
  await act(async () => useSplitChatStore.getState().close());
  expect(document.activeElement === field).toBe(true);
  expect(field.value.slice(field.selectionStart!, field.selectionEnd!)).toBe("nfi");
});

it("opens a chat dropped on the side panel beside the one that owns the panel", async () => {
  const ref = scopeThreadRef(thread.environmentId, thread.id);
  const other = scopeThreadRef(thread.environmentId, ThreadId.make("other"));
  useRightPanelStore.getState().open(ref, "files");
  await act(async () =>
    root.render(
      <RouterContextProvider router={router}>
        <SplitChatSurface target={{ kind: "server", threadRef: ref }} />
      </RouterContextProvider>,
    ),
  );
  const panel = host.querySelector('[aria-label="Search files"]')!;
  const point = vi.fn(() => panel);
  document.elementFromPoint = point;
  await act(async () => dropThreadContext({ x: 1, y: 1 }, [other]));
  expect(point).toHaveBeenCalled();
  expect(useSplitChatStore.getState().split?.panes).toEqual([ref, other]);
});

it("does not treat a maximized panel becoming a sheet as a request to restore chat focus", async () => {
  let narrow = false;
  const changes = new EventTarget();
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: narrow && query === "(max-width: 980px)",
    addEventListener: changes.addEventListener.bind(changes),
    removeEventListener: changes.removeEventListener.bind(changes),
  }));
  const ref = await openSplitWithFiles();
  await act(async () => useRightPanelStore.getState().setMaximized(ref, true));
  const field = host.querySelector<HTMLInputElement>('[aria-label="Search files"]')!;
  field.value = "model";
  field.focus();
  field.setSelectionRange(1, 4, "backward");
  for (const sheet of [true, false]) {
    narrow = sheet;
    await act(async () => {
      changes.dispatchEvent(new Event("change"));
    });
    expect(host.querySelector('[data-chat-column-maximized-away="true"]') !== null).toBe(!narrow);
    expect(document.activeElement === field).toBe(true);
    expect(field.selectionDirection).toBe("backward");
  }
});
