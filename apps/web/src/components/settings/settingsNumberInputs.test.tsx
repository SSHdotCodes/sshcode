// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { IntervalSecondsField } from "./IntervalSecondsField";
import { WholeNumberInput } from "./WholeNumberInput";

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

const render = (node: ReactNode) => act(() => root.render(node));

const Days = (props: { value: number | null; onCommit: (days: number) => void }) => (
  <WholeNumberInput label="Days" min={1} max={90} className="" {...props} />
);

/** Each entry is what the field holds after one more key. */
async function edit(texts: readonly string[], leave: "blur" | "enter" = "blur") {
  const input = host.querySelector("input")!;
  await act(() => input.focus());
  for (const text of texts) {
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  return {
    input,
    done: () =>
      act(() => {
        if (leave === "blur") input.blur();
        else
          input.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
          );
      }),
  };
}

it.each(["blur", "enter"] as const)(
  "typing 30 days never saves the 3 on the way (%s)",
  async (leave) => {
    const save = vi.fn();
    await render(<Days value={14} onCommit={save} />);
    const { done } = await edit(["", "3", "30"], leave);
    expect(save).not.toHaveBeenCalled();
    await done();
    expect(save).toHaveBeenCalledExactlyOnceWith(30);
  },
);

it.each(["", "3.5", "0", "91"])("goes back to the saved days after %j", async (text) => {
  const save = vi.fn();
  await render(<Days value={14} onCommit={save} />);
  const { input, done } = await edit([text]);
  await done();
  expect(save).not.toHaveBeenCalled();
  expect(input.value).toBe("14");
});

it("saves one computer's days for both when they differ", async () => {
  const save = vi.fn();
  await render(<Days value={null} onCommit={save} />);
  expect(host.querySelector("input")!.value).toBe("");
  const { done } = await edit(["1", "14"]);
  await done();
  expect(save).toHaveBeenCalledExactlyOnceWith(14);
});

it("an interval is saved when the edit is done, not at every key", async () => {
  const save = vi.fn();
  await render(<IntervalSecondsField label="Git fetch" value={30} step={5} onCommit={save} />);
  const { done } = await edit(["", "3", "30", "300"]);
  expect(save).not.toHaveBeenCalled();
  await done();
  expect(save).toHaveBeenCalledExactlyOnceWith(300);
});

it("an emptied interval goes back to the saved one instead of turning the work off", async () => {
  const save = vi.fn();
  await render(<IntervalSecondsField label="Git fetch" value={30} step={5} onCommit={save} />);
  const { input, done } = await edit([""]);
  await done();
  expect(save).not.toHaveBeenCalled();
  expect(input.value).toBe("30");
});
