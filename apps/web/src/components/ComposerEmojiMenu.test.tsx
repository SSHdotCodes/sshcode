import { act, type ReactElement, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("@t3tools/shared/emoji", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/shared/emoji")>()),
  loadEmojiData: async () => [["🚀", "rocket", "launch space"]],
}));

vi.mock("./composerEmojiRecents", () => ({
  readEmojiRecents: () => [],
  rememberEmoji: () => ["rocket"],
}));

vi.mock("./ui/popover", () => ({
  Popover: ({
    open,
    onOpenChange,
    children,
  }: {
    open: boolean;
    onOpenChange?: (open: boolean) => void;
    children: ReactNode;
  }) => (
    <div data-popover-open={open} data-on-open-change={onOpenChange}>
      {children}
    </div>
  ),
  PopoverTrigger: ({ render, children }: { render: ReactElement; children?: ReactNode }) => (
    <div>
      {render}
      {children}
    </div>
  ),
  PopoverPopup: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock("./ui/tooltip", () => ({
  Tooltip: ({ children }: { children?: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ render, children }: { render: ReactElement; children?: ReactNode }) => (
    <>
      {render}
      {children}
    </>
  ),
  TooltipPopup: () => null,
}));

import { ComposerEmojiMenu } from "./ComposerEmojiMenu";

let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("document", { getElementById: () => null });
  vi.stubGlobal("window", { clearTimeout: vi.fn(), setTimeout: vi.fn() });
});

afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = undefined;
  vi.unstubAllGlobals();
});

describe("ComposerEmojiMenu", () => {
  it("falls back to the current selection instead of throwing RangeError after the draft shrinks", async () => {
    const insertContentAt = vi.fn();
    const editor = {
      isFocused: false,
      isDestroyed: false,
      isActive: () => false,
      on: vi.fn(),
      off: vi.fn(),
      view: {
        composing: false,
        dom: {
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          setAttribute: vi.fn(),
          removeAttribute: vi.fn(),
        },
      },
      state: {
        doc: { content: { size: 20 }, textBetween: () => "" },
        selection: {
          from: 15,
          to: 18,
          empty: false,
          $from: { parent: { type: { spec: {} }, textBetween: () => "" }, parentOffset: 0 },
        },
      },
      chain() {
        return {
          focus: () => ({
            insertContentAt: (range: { from: number; to: number }, content: unknown) => ({
              run: () => {
                if (range.from < 0 || range.to > editor.state.doc.content.size) {
                  throw new RangeError(`Position ${range.to} out of range`);
                }
                insertContentAt(range, content);
                return true;
              },
            }),
          }),
        };
      },
    };

    await act(async () => {
      renderer = create(
        <ComposerEmojiMenu
          editor={editor as never}
          disabled={false}
          onKeyHandlerChange={vi.fn()}
        />,
      );
    });

    const popovers = renderer!.root.findAll(
      (node) => node.type === "div" && "data-popover-open" in node.props,
    );
    await act(async () => {
      popovers[0]!.props["data-on-open-change"](true);
      await Promise.resolve();
      await Promise.resolve();
    });

    // Another window clears/shrinks the draft while the emoji picker is open.
    editor.state = {
      doc: { content: { size: 2 }, textBetween: () => "" },
      selection: {
        from: 1,
        to: 1,
        empty: true,
        $from: { parent: { type: { spec: {} }, textBetween: () => "" }, parentOffset: 0 },
      },
    };

    const rocket = renderer!.root.findByProps({ "aria-label": ":rocket:" });
    await act(async () => {
      rocket.props.onClick();
    });

    expect(insertContentAt).toHaveBeenCalledWith({ from: 1, to: 1 }, { type: "text", text: "🚀" });
  });
});
