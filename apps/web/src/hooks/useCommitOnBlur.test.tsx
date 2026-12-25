// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { DraftInput } from "../components/ui/draft-input";

let root: Root;
let host: HTMLElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const show = (node: ReactNode) => act(() => root.render(node));
const input = () => host.querySelector("input")!;
const type = (text: string) =>
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), text);
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });

it("leaves a name alone that another window changed while this field only had the focus", async () => {
  const save = vi.fn();
  await show(<DraftInput aria-label="Name" value="Work" onCommit={save} />);
  await act(() => input().focus());
  await show(<DraftInput aria-label="Name" value="Office" onCommit={save} />);
  expect(input().value).toBe("Office");
  await act(() => input().blur());
  expect(save).not.toHaveBeenCalled();
  expect(input().value).toBe("Office");
});

it("saves what was typed, once, and keeps it from a change made elsewhere meanwhile", async () => {
  const save = vi.fn();
  await show(<DraftInput aria-label="Name" value="Work" onCommit={save} />);
  await act(() => input().focus());
  await type("Home");
  await show(<DraftInput aria-label="Name" value="Office" onCommit={save} />);
  expect(input().value).toBe("Home");
  await act(() => input().blur());
  expect(save).toHaveBeenCalledExactlyOnceWith("Home");
});

it("saves a name half typed when a shortcut leads to another page", async () => {
  const save = vi.fn();
  await show(<DraftInput aria-label="Name" value="Work" onCommit={save} />);
  await act(() => input().focus());
  await type("Home");
  await show(null);
  expect(save).toHaveBeenCalledExactlyOnceWith("Home");
});

it("saves once when saving takes the field away", async () => {
  const save = vi.fn(() => root.render(null));
  await show(<DraftInput aria-label="Name" value="" onCommit={save} />);
  await act(() => input().focus());
  await type("OpenRouter");
  await act(() => input().blur());
  expect(host.querySelector("input")).toBeNull();
  expect(save).toHaveBeenCalledExactlyOnceWith("OpenRouter");
});
