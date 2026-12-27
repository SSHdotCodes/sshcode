// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { ThreadFindBar } from "./ThreadFindBar";

it("returns to the original selection after a repeated Find, and falls back if that control went away", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const editor = document.body.appendChild(document.createElement("textarea"));
  const fallback = document.body.appendChild(document.createElement("button"));
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const close = vi.fn();
  const show = (focusRequestId: number) =>
    act(async () =>
      root.render(
        <ThreadFindBar
          open={focusRequestId > 0}
          query=""
          matchCount={0}
          status={null}
          onRetry={vi.fn()}
          activeIndex={0}
          navigationId={0}
          settled
          focusRequestId={focusRequestId}
          onQueryChange={vi.fn()}
          onNext={vi.fn()}
          onPrevious={vi.fn()}
          onClose={close}
          onFocusFallback={() => fallback.focus()}
        />,
      ),
    );
  try {
    editor.value = "Keep this word";
    editor.focus();
    editor.setSelectionRange(5, 9);
    await show(1);
    await show(2);
    const input = container.querySelector("input")!;
    expect(document.activeElement).toBe(input);
    act(() => {
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(close).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(editor);
    expect([editor.selectionStart, editor.selectionEnd]).toEqual([5, 9]);

    await show(0);
    await show(1);
    editor.remove();
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Close find"]')!.click());
    expect(close).toHaveBeenCalledTimes(2);
    expect(document.activeElement).toBe(fallback);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    fallback.remove();
    editor.remove();
    vi.unstubAllGlobals();
  }
});
