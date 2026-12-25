// @vitest-environment jsdom
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { makeThreadFixture, makeThreadProjectionFixture } from "../test-fixtures";
import ChatView from "./ChatView";

const thread = makeThreadFixture({ worktreePath: "/work/tree" });
const base = makeThreadProjectionFixture();

const state = vi.hoisted(() => ({
  items: [] as ReadonlyArray<unknown>,
  status: null as unknown,
}));
const bootstrap = { shell: thread, detailRef: null };
const detail = { projection: base };

vi.mock("../state/entities", async (load) => ({
  ...(await load<typeof import("../state/entities")>()),
  useThreadBootstrap: () => bootstrap,
  useThreadProjection: () => detail,
  useThreadStatus: () => "live",
  useThreadVisibleTurnItems: () => state.items,
}));
vi.mock("../state/vcs", async (load) => {
  const { vcsEnvironment, ...rest } = await load<typeof import("../state/vcs")>();
  return { ...rest, vcsEnvironment: { ...vcsEnvironment, status: () => state.status } };
});
vi.mock("./chat/ChatHeader", () => ({ ChatHeader: () => null }));
vi.mock("./chat/ChatComposer", () => ({ ChatComposer: () => null }));
vi.mock("./chat/MessagesTimeline", () => ({ MessagesTimeline: () => null }));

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

const finishedCommand = (ordinal: number) =>
  ({
    position: ordinal,
    visibility: "local",
    sourceThreadId: thread.id,
    sourceItemId: `command-${ordinal}`,
    item: {
      id: `command-${ordinal}`,
      threadId: thread.id,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "completed",
      title: "Command",
      startedAt: base.thread.createdAt,
      completedAt: base.thread.createdAt,
      updatedAt: base.thread.createdAt,
      type: "command_execution",
      input: "ls",
      output: "",
    },
  }) as unknown as OrchestrationV2ProjectedTurnItem;

/** How often the chat follows its git status while ten commands finish, one after the other. */
async function followsDuringTenCommands(status: AsyncResult.AsyncResult<unknown, unknown>) {
  let follows = 0;
  state.status = Atom.make(() => {
    follows++;
    return status;
  });
  for (let commands = 0; commands <= 10; commands++) {
    state.items = Array.from({ length: commands }, (_, index) => finishedCommand(index));
    await act(async () =>
      root.render(
        <RouterContextProvider router={router}>
          <ChatView
            routeKind="server"
            environmentId={thread.environmentId}
            threadId={thread.id}
            // A new value redraws the chat, as a change of its projection does.
            data-commands={commands}
          />
        </RouterContextProvider>,
      ),
    );
  }
  return follows;
}

it("follows the git status of a working chat once, not anew after each command", async () => {
  expect(await followsDuringTenCommands(AsyncResult.success({ isRepo: false }))).toBe(1);
});

it("follows a git status that failed anew after each command", async () => {
  const failed = AsyncResult.failure(Cause.fail(new Error("The folder is busy.")));
  expect(await followsDuringTenCommands(failed)).toBe(11);
});
