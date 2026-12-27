// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { installFileEditorDismissal } from "./fileEditorDismissal";

describe("installFileEditorDismissal", () => {
  let root: HTMLDivElement | null = null;

  afterEach(() => {
    root?.remove();
    root = null;
  });

  function setup() {
    root = document.createElement("div");
    const host = document.createElement("diffs-container");
    const shadow = host.attachShadow({ mode: "open" });
    const content = document.createElement("div");
    content.setAttribute("data-content", "");
    content.tabIndex = 0;
    shadow.append(content);
    root.append(host);
    document.body.append(root);
    content.focus();

    const setSelections = vi.fn();
    const onDismiss = vi.fn();
    const uninstall = installFileEditorDismissal({
      root,
      editor: { setSelections },
      isBlocked: () => false,
      onDismiss,
    });
    return { content, setSelections, onDismiss, uninstall };
  }

  it("ignores Escape while composing or confirming IME text", () => {
    const { content, setSelections, onDismiss, uninstall } = setup();
    try {
      document.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          isComposing: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      document.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          keyCode: 229,
          bubbles: true,
          cancelable: true,
        }),
      );
      expect(onDismiss).not.toHaveBeenCalled();
      expect(setSelections).not.toHaveBeenCalled();
      expect(document.activeElement).not.toBe(document.body);

      document.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
      expect(onDismiss).toHaveBeenCalledTimes(1);
      expect(setSelections).toHaveBeenCalledWith([]);
      expect(content.matches(":focus")).toBe(false);
    } finally {
      uninstall();
    }
  });
});
