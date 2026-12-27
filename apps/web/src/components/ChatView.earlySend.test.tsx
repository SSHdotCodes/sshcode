// @vitest-environment jsdom
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { makeThreadFixture, makeThreadProjectionFixture } from "../test-fixtures";
import { whileSwitchingBranch } from "../state/branchSwitches";
import ChatView from "./ChatView";

const thread = makeThreadFixture();
const bootstrap = { shell: thread, detailRef: null };
const detail = { projection: makeThreadProjectionFixture() };
const state = vi.hoisted(() => ({ granted: false, pending: true, phase: "connecting" }));
const composer = vi.hoisted(() => ({
  props: null as unknown as {
    readonly onSend: () => void;
    readonly isSendBusy: boolean;
    readonly sendDisabledReason: string | null;
  },
}));

vi.mock("../state/entities", async (load) => ({
  ...(await load<typeof import("../state/entities")>()),
  useThreadBootstrap: () => bootstrap,
  useThreadProjection: () => detail,
  useThreadStatus: () => "cached",
}));
vi.mock("../state/session", async (load) => ({
  ...(await load<typeof import("../state/session")>()),
  readEnvironmentScope: () => state.granted,
  useEnvironmentScope: () => state.granted,
  useEnvironmentScopesPending: () => state.pending,
}));
vi.mock("../state/environments", async (load) => ({
  ...(await load<typeof import("../state/environments")>()),
  useEnvironments: () => ({
    isReady: true,
    environments: [
      {
        environmentId: thread.environmentId,
        label: "This Mac",
        entry: { enabled: true },
        connection: { phase: state.phase, resting: false },
        serverConfig: null,
      },
    ],
  }),
}));
vi.mock("./chat/ChatHeader", () => ({ ChatHeader: () => null }));
vi.mock("./chat/ChatComposer", () => ({
  ChatComposer: (props: typeof composer.props) => {
    composer.props = props;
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

const render = (next: Partial<typeof state>) => {
  Object.assign(state, next);
  return act(async () =>
    root.render(
      <RouterContextProvider router={router}>
        <ChatView
          key={state.phase}
          routeKind="server"
          environmentId={thread.environmentId}
          threadId={thread.id}
        />
      </RouterContextProvider>,
    ),
  );
};

it("holds a message sent before the computer said what this window may do", async () => {
  await render({ granted: false, pending: true, phase: "connecting" });
  expect(composer.props.sendDisabledReason).toBeNull();
  expect(composer.props.isSendBusy).toBe(false);
  await act(async () => composer.props.onSend());
  expect(composer.props.isSendBusy).toBe(true);
});

it("still says so when the computer refuses", async () => {
  await render({ granted: false, pending: false, phase: "connected" });
  expect(composer.props.sendDisabledReason).toBe("This connection cannot change chats.");
  await act(async () => composer.props.onSend());
  expect(composer.props.isSendBusy).toBe(false);
});

it("keeps a message in the box while Git switches the chat's branch", async () => {
  await render({ granted: true, pending: false, phase: "connected" });
  expect(composer.props.sendDisabledReason).toBeNull();
  let switched = () => {};
  const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
  const switching = whileSwitchingBranch(key, () => new Promise((resolve) => (switched = resolve)));
  await act(async () => {});
  expect(composer.props.sendDisabledReason).toBe("Git is still switching the branch");
  await act(async () => {
    switched();
    await switching;
  });
  expect(composer.props.sendDisabledReason).toBeNull();
});
