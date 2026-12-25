// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { DraftInput } from "./draft-input";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const input = () => container.querySelector("input")!;

async function show(value: string, onCommit: (next: string) => void) {
  await act(async () =>
    root.render(<DraftInput aria-label="Name" value={value} onCommit={onCommit} />),
  );
}

async function type(value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), value);
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("does not write the old value back when it was only focused while the value changed", async () => {
  const onCommit = vi.fn();
  await show("old", onCommit);
  await act(async () => input().focus());
  // Another window or computer saves a new value.
  await show("new", onCommit);
  expect(input().value).toBe("new");
  await act(async () => input().blur());
  expect(onCommit).not.toHaveBeenCalled();
});

it("keeps what was typed when the value changes, and saves it", async () => {
  const onCommit = vi.fn();
  await show("old", onCommit);
  await act(async () => input().focus());
  await type("mine");
  await show("new", onCommit);
  expect(input().value).toBe("mine");
  await act(async () => input().blur());
  expect(onCommit).toHaveBeenCalledExactlyOnceWith("mine");
});
