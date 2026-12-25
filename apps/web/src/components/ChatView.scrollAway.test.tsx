// @vitest-environment jsdom
// The timeline has no list while a chat is empty or its messages are on their way.
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import type { LegendListRef } from "@legendapp/list/react";
import { act, type RefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { makeThreadFixture } from "../test-fixtures";
import ChatView from "./ChatView";

const thread = makeThreadFixture();
const bootstrap = { shell: thread, detailRef: null };
const timeline = vi.hoisted(() => ({
  props: null as unknown as {
    readonly listRef: RefObject<LegendListRef | null>;
    readonly onListMount?: () => void;
    readonly liveFollowEnabled: boolean;
  },
}));

vi.mock("../state/entities", async (load) => ({
  ...(await load<typeof import("../state/entities")>()),
  useThreadBootstrap: () => bootstrap,
}));
vi.mock("./chat/ChatHeader", () => ({ ChatHeader: () => null }));
vi.mock("./chat/ChatComposer", () => ({ ChatComposer: () => null }));
vi.mock("./chat/MessagesTimeline", () => ({
  MessagesTimeline: (props: typeof timeline.props) => {
    timeline.props = props;
    return null;
  },
}));

const router = createRouter({
  routeTree: createRootRoute(),
  history: createMemoryHistory({ initialEntries: ["/"] }),
});
let root: Root;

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
  root = createRoot(document.createElement("div"));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

const frames = (count: number) =>
  act(async () => {
    for (let frame = 0; frame < count; frame += 1)
      await new Promise((resolve) => requestAnimationFrame(resolve));
  });

const node = document.createElement("div");
const mountList = () =>
  act(async () => {
    timeline.props.listRef.current = {
      getScrollableNode: () => node,
      scrollToItem: () => Promise.resolve(),
      getState: () => ({
        data: [{}],
        scrollLength: 100,
        scroll: 900,
        contentLength: 1_000,
        positionAtIndex: () => 0,
        sizeAtIndex: () => 1_000,
      }),
    } as unknown as LegendListRef;
    timeline.props.onListMount?.();
  });

it.each([
  ["at once", 0],
  ["later than a dozen frames", 30],
])("scrolling up leaves the newest message when the messages came %s", async (_when, wait) => {
  await act(async () =>
    root.render(
      <RouterContextProvider router={router}>
        <ChatView routeKind="server" environmentId={thread.environmentId} threadId={thread.id} />
      </RouterContextProvider>,
    ),
  );
  await frames(wait);
  await mountList();
  await frames(5);
  expect(timeline.props.liveFollowEnabled).toBe(true);
  await act(async () => void node.dispatchEvent(new WheelEvent("wheel", { deltaY: -120 })));
  expect(timeline.props.liveFollowEnabled).toBe(false);
});
