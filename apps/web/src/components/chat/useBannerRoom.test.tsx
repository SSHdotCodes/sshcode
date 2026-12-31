// @vitest-environment jsdom

import { act, useState } from "react";
import { createStore } from "zustand";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { useBannerRoom } from "./useBannerRoom";

const resize = vi.hoisted(() => ({ callbacks: new Set<() => void>() }));
vi.mock("~/lib/observeResize", () => ({
  observeResize: (_element: unknown, callback: () => void) => {
    resize.callbacks.add(callback);
    return () => resize.callbacks.delete(callback);
  },
}));

let container: HTMLDivElement;
let root: Root;
let room = 0;
let bannerHeight = 0;
const overflow = createStore(() => false);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(() => bannerHeight);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  bannerHeight = 0;
});

afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  resize.callbacks.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function Chat({ chat }: { readonly chat: string }) {
  const [lane, setLane] = useState<HTMLElement | null>(null);
  room = useBannerRoom(lane, chat, overflow);
  return <div ref={setLane} />;
}
const show = (chat: string, overflows: boolean) =>
  act(() => {
    overflow.setState(overflows);
    root.render(<Chat chat={chat} />);
  });
const banner = (height: number) =>
  act(() => {
    bannerHeight = height;
    for (const callback of resize.callbacks) callback();
  });

it("clears the first lines of a chat that has nothing to scroll, until the banner closes", async () => {
  await show("short", false);
  expect(room).toBe(0);
  await banner(90);
  expect(room).toBe(90);

  // An answer that grows past the screen must not jump back under the banner.
  await show("short", true);
  expect(room).toBe(90);

  await banner(0);
  expect(room).toBe(0);
  await banner(90);
  expect(room).toBe(0);
});

it("leaves a long chat where it is, and gives each chat its own room", async () => {
  await show("long", true);
  await banner(90);
  expect(room).toBe(0);
  await show("short", false);
  expect(room).toBe(90);
  await show("long", true);
  expect(room).toBe(0);
});

it("makes room when the messages start fitting under an open banner", async () => {
  await show("long", true);
  await banner(90);
  expect(room).toBe(0);
  await act(() => overflow.setState(false));
  expect(room).toBe(90);
});
