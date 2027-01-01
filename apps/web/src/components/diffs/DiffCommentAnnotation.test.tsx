// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { DiffCommentAnnotation } from "./DiffCommentAnnotation";

const confirm = vi.hoisted(() => vi.fn<() => Promise<boolean> | undefined>(() => undefined));
vi.mock("../../confirmDialog", () => ({ requestConfirmDialog: confirm }));

it("keeps Escape and send shortcuts in the IME until composition ends", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const onCancel = vi.fn();
  const onComment = vi.fn();
  const onOuterKey = vi.fn();
  document.body.addEventListener("keydown", onOuterKey);

  try {
    await act(() =>
      root.render(
        <DiffCommentAnnotation
          kind="draft"
          rangeLabel="3"
          text="Draft"
          onTextChange={() => undefined}
          onCancel={onCancel}
          onComment={onComment}
          focusOnMount={false}
        />,
      ),
    );
    const textarea = container.querySelector("textarea")!;
    for (const composition of [{ isComposing: true }, { keyCode: 229 }]) {
      for (const shortcut of [{ key: "Escape" }, { key: "Enter", metaKey: true }]) {
        const event = new KeyboardEvent("keydown", {
          ...composition,
          ...shortcut,
          bubbles: true,
          cancelable: true,
        });
        await act(() => {
          textarea.dispatchEvent(event);
        });
        expect(event.defaultPrevented).toBe(false);
      }
    }
    expect(onCancel).not.toHaveBeenCalled();
    expect(onComment).not.toHaveBeenCalled();
    expect(onOuterKey).not.toHaveBeenCalled();

    await act(() => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }),
      );
    });
    expect(onCancel).toHaveBeenCalledOnce();
    expect(onComment).toHaveBeenCalledExactlyOnceWith("Draft");
  } finally {
    await act(() => root.unmount());
    document.body.removeEventListener("keydown", onOuterKey);
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("says what the shortcut does, which is what the button beside it does", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const hint = async (submitLabel?: string) => {
    await act(() =>
      root.render(
        <DiffCommentAnnotation
          kind="draft"
          rangeLabel="3"
          text=""
          onCancel={vi.fn()}
          onComment={vi.fn()}
          focusOnMount={false}
          {...(submitLabel ? { submitLabel } : {})}
        />,
      ),
    );
    return [...container.querySelectorAll("span")].find((span) =>
      span.textContent?.includes("Enter to"),
    )?.textContent;
  };

  expect(await hint()).toBe("⌘/Ctrl Enter to comment");
  expect(await hint("Add to review")).toBe("⌘/Ctrl Enter to add to review");
  await act(() => root.unmount());
  vi.unstubAllGlobals();
});

it("asks before Escape throws away a typed comment", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const onCancel = vi.fn();
  // The dialog listens here; the press that opens it must not also close it.
  const onDocumentKey = vi.fn();
  document.addEventListener("keydown", onDocumentKey);
  const escape = async (text: string) => {
    await act(async () => {
      root.render(
        <DiffCommentAnnotation
          kind="draft"
          rangeLabel="3"
          text={text}
          onTextChange={() => undefined}
          onCancel={onCancel}
          onComment={vi.fn()}
          focusOnMount={false}
        />,
      );
    });
    await act(async () => {
      container
        .querySelector("textarea")!
        .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
  };

  confirm.mockReturnValueOnce(Promise.resolve(false));
  await escape("A long thought");
  expect(confirm).toHaveBeenLastCalledWith("Discard your comment?", { variant: "destructive" });
  expect(onCancel).not.toHaveBeenCalled();
  expect(onDocumentKey).not.toHaveBeenCalled();

  confirm.mockReturnValueOnce(Promise.resolve(true));
  await escape("A long thought");
  expect(onCancel).toHaveBeenCalledOnce();

  confirm.mockClear();
  await escape("  ");
  expect(confirm).not.toHaveBeenCalled();
  expect(onCancel).toHaveBeenCalledTimes(2);
  await act(() => root.unmount());
  document.removeEventListener("keydown", onDocumentKey);
  container.remove();
  vi.unstubAllGlobals();
});

it("keeps the selected words when focus returns to a draft", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(() =>
      root.render(
        <DiffCommentAnnotation
          kind="draft"
          rangeLabel="3"
          text="Replace this part"
          onTextChange={vi.fn()}
          onComment={vi.fn()}
          onCancel={vi.fn()}
          focusOnMount={false}
        />,
      ),
    );
    const field = container.querySelector("textarea")!;
    field.focus();
    expect(field.selectionStart).toBe(field.value.length);
    field.setSelectionRange(8, 12, "backward");
    container.querySelector("button")!.focus();
    field.focus();
    expect(field.value.slice(field.selectionStart, field.selectionEnd)).toBe("this");
    expect(field.selectionDirection).toBe("backward");
  } finally {
    await act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
