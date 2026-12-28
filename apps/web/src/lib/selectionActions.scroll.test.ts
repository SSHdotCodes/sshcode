// @vitest-environment jsdom
import { expect, it, vi } from "vite-plus/test";
import { observeSelectionActions } from "./selectionActions";

it("keeps Cite when nearby output scrolls, but dismisses it when the selected text moves", () => {
  const viewport = document.body.appendChild(document.createElement("div"));
  const reply = viewport.appendChild(document.createElement("p"));
  const output = viewport.appendChild(document.createElement("pre"));
  reply.textContent = "Selected text";
  output.textContent = "Running";
  const selection = document.getSelection()!;
  const onDismiss = vi.fn();
  const actions = observeSelectionActions({ element: viewport, onSelection: vi.fn(), onDismiss });
  try {
    selection.selectAllChildren(reply);
    output.dispatchEvent(new Event("scroll"));
    expect(onDismiss).not.toHaveBeenCalled();

    // Selecting the whole paragraph can place the end at the start of the next block.
    selection.extend(output.firstChild!, 0);
    output.dispatchEvent(new Event("scroll"));
    expect(onDismiss).not.toHaveBeenCalled();

    selection.extend(output.firstChild!, 2);
    output.dispatchEvent(new Event("scroll"));
    expect(onDismiss).toHaveBeenCalledOnce();
    viewport.dispatchEvent(new Event("scroll"));
    expect(onDismiss).toHaveBeenCalledTimes(2);
  } finally {
    actions.dispose();
    selection.removeAllRanges();
    viewport.remove();
  }
});
