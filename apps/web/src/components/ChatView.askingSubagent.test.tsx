// @vitest-environment jsdom
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { makeThreadFixture, makeThreadProjectionFixture } from "../test-fixtures";
import ChatView from "./ChatView";
import type { ComposerBannerStackItem } from "./chat/ComposerBannerStack";

const thread = makeThreadFixture();
const child = {
  ...makeThreadFixture(),
  id: ThreadId.make("asking"),
  environmentId: EnvironmentId.make("other-computer"),
  title: "Asks something",
  hasPendingApprovals: false,
  hasPendingUserInput: true,
};
// The turn that started the subagent is not among the loaded ones.
const detail = { projection: { ...makeThreadProjectionFixture(), subagents: [] } };
const asking = [child];
const bootstrap = { shell: thread, detailRef: null };

vi.mock("../state/entities", async (load) => ({
  ...(await load<typeof import("../state/entities")>()),
  useThreadBootstrap: () => bootstrap,
  useThreadProjection: () => detail,
  useThreadStatus: () => "live",
  useChildThreadInputs: () => asking,
}));
vi.mock("./chat/ChatHeader", () => ({ ChatHeader: () => null }));
vi.mock("./chat/ChatComposer", () => ({
  ChatComposer: (props: { bannerItems: ReadonlyArray<ComposerBannerStackItem> }) =>
    props.bannerItems.map((item) => <div key={item.id}>{item.actions}</div>),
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

it("opens an asking subagent on the computer it runs on", async () => {
  await act(async () =>
    root.render(
      <RouterContextProvider router={router}>
        <ChatView routeKind="server" environmentId={thread.environmentId} threadId={thread.id} />
      </RouterContextProvider>,
    ),
  );
  const open = [...host.querySelectorAll("button")].find(
    (button) => button.textContent === "Open question",
  );
  await act(async () => open!.click());
  expect(router.history.location.pathname).toBe("/other-computer/asking");
});
