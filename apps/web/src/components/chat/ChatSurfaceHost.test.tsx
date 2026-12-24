// @vitest-environment jsdom

import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { Atom } from "effect/reactivity";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import type { ThreadRouteTarget } from "../../threadRoutes";
import { ChatSurfaceHost } from "./ChatSurfaceHost";
import { useKeptChatPaneHidden, KeptChatPane } from "./KeptChatPane";

const route = vi.hoisted(() => ({ params: {} as Record<string, string> }));
vi.mock("@tanstack/react-router", () => ({
  useParams: ({ select }: { select: (params: Record<string, string>) => unknown }) =>
    select(route.params),
}));

const list = vi.hoisted(() => ({ atom: null as unknown }));
vi.mock("../../state/threads", async () => {
  const { Atom } = await import("effect/reactivity");
  list.atom = Atom.make<ReadonlyArray<string>>([]).pipe(Atom.keepAlive);
  return { environmentThreadShells: { threadRefsAtom: list.atom } };
});
const setList = (rows: ReadonlyArray<string>) =>
  appAtomRegistry.set(list.atom as Atom.Writable<ReadonlyArray<string>>, rows);

const seen = vi.hoisted(() => ({ mounts: 0, stops: 0, targets: [] as unknown[], hidden: false }));
vi.mock("./SplitChatSurface", async () => {
  const { useState } = await import("react");
  function Chat() {
    seen.hidden = useKeptChatPaneHidden();
    useState(() => (seen.mounts += 1));
    useEffect(() => () => void (seen.stops += 1), []);
    return <p>chat</p>;
  }
  return {
    SplitChatSurface: ({ target }: { target: ThreadRouteTarget }) => {
      seen.targets.push(target);
      return (
        <KeptChatPane hidden={false}>
          <Chat />
        </KeptChatPane>
      );
    },
  };
});

let root: Root;
let container: HTMLDivElement;
const open = async (params: Record<string, string>) => {
  route.params = params;
  await act(() =>
    root.render(
      <AppAtomRegistryProvider>
        <ChatSurfaceHost />
      </AppAtomRegistryProvider>,
    ),
  );
};
const chatShown = () => {
  const chat = container.querySelector("p");
  return chat === null ? null : chat.style.display !== "none";
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.assign(seen, { mounts: 0, stops: 0, targets: [], hidden: false });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

// Runs first: once the chat's code is there, every later chat is shown at once.
it("lets the sidebar's list be painted before the first chat", async () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (frame: FrameRequestCallback) => frames.push(frame));
  vi.stubGlobal("cancelAnimationFrame", () => {});
  await open({ environmentId: "mac", threadId: "one" });
  expect(frames).toHaveLength(0);

  await act(() => setList(["one"]));
  expect(frames).toHaveLength(1);
  expect(chatShown()).toBeNull();

  await act(async () => frames[0]!(0));
  await vi.waitFor(() => expect(chatShown()).toBe(true));
  expect(seen.mounts).toBe(1);
});

it("keeps the chat mounted, hidden and at rest while another page is open", async () => {
  await open({});
  expect(chatShown()).toBeNull();

  await open({ environmentId: "mac", threadId: "one" });
  await vi.waitFor(() => expect(chatShown()).toBe(true));
  expect(seen).toMatchObject({ mounts: 1, stops: 0, hidden: false });

  await open({});
  expect(chatShown()).toBe(false);
  expect(seen).toMatchObject({ mounts: 1, stops: 1, hidden: true });

  await open({ environmentId: "mac", threadId: "one" });
  expect(chatShown()).toBe(true);
  expect(seen).toMatchObject({ mounts: 1, hidden: false });
  // The same object throughout: a kept chat only skips rendering for an unchanged target.
  expect(new Set(seen.targets).size).toBe(1);

  await open({ draftId: "draft" });
  expect(seen.targets.at(-1)).toEqual({ kind: "draft", draftId: "draft" });
});
