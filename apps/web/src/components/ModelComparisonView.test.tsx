// @vitest-environment jsdom
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import { ThreadId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { makeThreadFixture } from "../test-fixtures";
import { SplitChatDock, SplitChatPaneContext } from "./chat/SplitChatPaneContext";
import { ModelComparisonView } from "./ModelComparisonView";

const server = vi.hoisted(() => ({
  threads: [] as unknown[],
  got: [] as string[],
  off: "" as string,
}));

// Only the part of a column that holds its side panel.
vi.mock("./ChatView", () => ({
  default: ({ threadId }: { threadId: string }) => (
    <SplitChatDock>
      <aside data-panel-of={threadId} />
    </SplitChatDock>
  ),
}));
vi.mock("../state/entities", async (load) => ({
  ...(await load<typeof import("../state/entities")>()),
  useThreadShells: () => server.threads,
  useServerConfigs: () => new Map(),
  useThreadProjection: () => null,
}));
vi.mock("../state/session", async (load) => ({
  ...(await load<typeof import("../state/session")>()),
  useEnvironmentScope: () => true,
}));
vi.mock("../state/use-orchestration-command", () => ({
  useOrchestrationCommand: () => async (request: { input: { threadId: string } }) => {
    server.got.push(request.input.threadId);
    return request.input.threadId === server.off
      ? AsyncResult.fail(new Error("Account is off."))
      : AsyncResult.success(undefined);
  },
}));

const ids = [ThreadId.make("opus"), ThreadId.make("sol")];
const comparison = { id: "compare", title: "Build", threadIds: ids };
const router = createRouter({
  routeTree: createRootRoute(),
  history: createMemoryHistory({ initialEntries: ["/"] }),
});

beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(() => vi.unstubAllGlobals());

it("sends a follow-up again only to the chat without it, after a look at another chat", async () => {
  server.threads = ids.map((id) => makeThreadFixture({ id }));
  const { environmentId } = makeThreadFixture();
  const open = async () => {
    const host = document.createElement("div");
    const root = createRoot(host);
    await act(async () =>
      root.render(
        <RouterContextProvider router={router}>
          <ModelComparisonView environmentId={environmentId} comparison={comparison} />
        </RouterContextProvider>,
      ),
    );
    return {
      host,
      send: () =>
        act(async () => {
          host
            .querySelector("form")!
            .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
        }),
      leave: () => act(async () => root.unmount()),
    };
  };
  useComposerDraftStore
    .getState()
    .setPrompt(DraftId.make(`comparison:${environmentId}:compare`), "And tests?");
  server.off = "sol";
  const first = await open();
  await first.send();
  expect(first.host.textContent).toContain("Account is off.");
  await first.leave();

  server.off = "";
  // The list can still be catching up when the comparison opens again.
  server.threads = [makeThreadFixture({ id: ids[0]! })];
  const partial = await open();
  await partial.send();
  expect(partial.host.querySelector("textarea")!.value).toBe("And tests?");
  expect(partial.host.textContent).toContain("Try 1 again");
  expect(partial.host.textContent).toContain("unavailable");
  await partial.leave();

  server.threads = ids.map((id) => makeThreadFixture({ id }));
  const second = await open();
  expect(second.host.textContent).toContain("Try 1 again");
  await second.send();
  expect(server.got).toEqual(["opus", "sol", "sol"]);
  await second.leave();
});

it("keeps each compared chat's side panel in its own column", async () => {
  server.threads = ids.map((id) => makeThreadFixture({ id }));
  const { environmentId } = makeThreadFixture();
  const host = document.createElement("div");
  const dock = document.createElement("div");
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <RouterContextProvider router={router}>
        <SplitChatPaneContext value={{ focused: true, splitShown: false, dock, controls: null }}>
          <ModelComparisonView environmentId={environmentId} comparison={comparison} />
        </SplitChatPaneContext>
      </RouterContextProvider>,
    ),
  );
  expect(dock.childElementCount).toBe(0);
  for (const id of ids)
    expect(
      host.querySelector(`[data-comparison-member="${id}"] [data-panel-of="${id}"]`),
    ).not.toBeNull();
  await act(async () => root.unmount());
});
