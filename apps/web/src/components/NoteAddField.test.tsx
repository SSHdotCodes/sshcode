// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { NoteAddField } from "./NoteAddField";

let root: Root;
let container: HTMLDivElement;
const add = vi.fn();

function Field() {
  const [value, setValue] = useState("");
  return <NoteAddField value={value} disabled={false} canAdd onChange={setValue} onAdd={add} />;
}

function input() {
  return container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Add an idea"]')!;
}
function addButton() {
  return Array.from(container.querySelectorAll("button")).find(
    (button) => button.textContent === "Add",
  );
}
async function type(text: string) {
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  await act(async () => {
    setValue.call(input(), text);
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  add.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<Field />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("offers Add only once there is text, and adds on click", async () => {
  expect(addButton()).toBeUndefined();
  await type("   ");
  expect(addButton()).toBeUndefined();
  await type("Try a mouse-only add");
  await act(async () => addButton()!.click());
  expect(add).toHaveBeenCalledOnce();
});

it("keeps the text as a draft when the field loses focus", async () => {
  await type("Half a thought");
  await act(async () => {
    input().focus();
    input().blur();
  });
  expect(add).not.toHaveBeenCalled();
  expect(input().value).toBe("Half a thought");
  expect(addButton()).toBeDefined();
});

it("adds on Enter only after the input method has finished composing", async () => {
  await type("First line\nSecond line");
  const pressEnter = (isComposing: boolean) =>
    act(async () => {
      input().dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, isComposing }),
      );
    });
  await pressEnter(true);
  expect(add).not.toHaveBeenCalled();
  await pressEnter(false);
  expect(add).toHaveBeenCalledOnce();
});
