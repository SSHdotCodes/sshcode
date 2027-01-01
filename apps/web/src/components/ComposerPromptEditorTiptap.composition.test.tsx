// @vitest-environment jsdom
import type { Editor } from "@tiptap/core";
import { act, createRef, useLayoutEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { serializeEditorDoc } from "~/composer-rich-text-doc";
import { ComposerPromptEditor, type ComposerPromptEditorHandle } from "./ComposerPromptEditor";

let root: Root;
let container: HTMLDivElement;
const handle = createRef<ComposerPromptEditorHandle>();
const command = vi.fn(() => true);
/** The message as the draft store has it, and a way for another window to change it. */
let draft = { value: "", cursor: 0 };
let change: (value: string, cursor?: number) => void;
let show: (props: { historyKey?: string; disabled?: boolean }) => void;

function Message({ initial }: { initial: string }) {
  const [current, setCurrent] = useState({ value: initial, cursor: initial.length });
  const [props, setProps] = useState<{ historyKey?: string; disabled?: boolean }>({
    historyKey: "chat",
  });
  useLayoutEffect(() => {
    draft = current;
    change = (value, cursor = current.cursor) => setCurrent({ value, cursor });
    show = setProps;
  });
  return (
    <ComposerPromptEditor
      {...props}
      ownerKey="chat"
      editorRef={handle}
      {...current}
      richTextEnabled
      contextRecords={new Map()}
      skills={[]}
      disabled={props.disabled ?? false}
      placeholder=""
      onChange={(value, cursor) => setCurrent({ value, cursor })}
      onCommandKeyDown={(key) => key === "Enter" && command()}
      onPaste={() => {}}
    />
  );
}

const box = () => container.querySelector<HTMLElement & { editor: Editor }>(".tiptap")!.editor;
const shown = () => serializeEditorDoc(box().state.doc).value;

/** What Chrome does for a word an input method is still working on. */
function compose(editor: Editor, from: number, to: number, text: string) {
  editor.view.dom.dispatchEvent(new CompositionEvent("compositionupdate", { data: text }));
  editor.view.dispatch(editor.state.tr.insertText(text, from, to));
}

const { getClientRects, getBoundingClientRect } = Range.prototype;

beforeEach(async () => {
  command.mockClear();
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  // jsdom lays nothing out, and has neither of these.
  Range.prototype.getClientRects = () => Object.assign([], { item: () => null });
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<Message initial="local " />));
  act(() => box().view.focus());
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  Range.prototype.getClientRects = getClientRects;
  Range.prototype.getBoundingClientRect = getBoundingClientRect;
  vi.unstubAllGlobals();
});

it("typing keeps the editor configured and still accepts a change to read-only", async () => {
  const editor = box();
  // Updating Tiptap's options redraws the view in addition to the edit itself.
  const configure = vi.spyOn(editor, "setOptions");
  await act(async () => {
    editor.commands.insertContentAt(7, "text");
  });
  expect(shown()).toBe("local text");
  expect(draft.value).toBe("local text");
  expect(configure).not.toHaveBeenCalled();
  await act(async () => show({ historyKey: "chat", disabled: true }));
  expect(editor.isEditable).toBe(false);
  await act(async () => show({ historyKey: "chat", disabled: false }));
  expect(editor.isEditable).toBe(true);
  expect(shown()).toBe("local text");
});

it("shows another window's change once the composition ends, however it ends", async () => {
  const editor = box();
  const composing = vi.spyOn(editor.view, "composing", "get").mockReturnValue(true);
  await act(async () => compose(editor, 7, 7, "字"));
  await act(async () => change("other window"));
  expect(shown()).toBe("local 字");
  // A click ends ProseMirror's composition, and no `compositionend` follows.
  composing.mockReturnValue(false);
  await act(async () => vi.advanceTimersByTimeAsync(50));
  expect(shown()).toBe("other window");
  expect(draft.value).toBe("other window");
});

it("refuses the Return that would send words the box does not show yet", async () => {
  const editor = box();
  const composing = vi.spyOn(editor.view, "composing", "get").mockReturnValue(true);
  await act(async () => compose(editor, 7, 7, "字"));
  await act(async () => change("qa:say other window"));
  expect(handle.current!.pendingInputWarning()).toMatch(/Finish typing/);
  composing.mockReturnValue(false);
  await act(async () => {
    expect(handle.current!.pendingInputWarning()).toMatch(/just changed/);
  });
  expect(shown()).toBe("qa:say other window");
  expect(handle.current!.pendingInputWarning()).toBeNull();
});

it("needs one Return after a composition nobody else touched", async () => {
  const editor = box();
  const composing = vi.spyOn(editor.view, "composing", "get").mockReturnValue(true);
  await act(async () => compose(editor, 7, 7, "字"));
  composing.mockReturnValue(false);
  editor.view.dom.dispatchEvent(new CompositionEvent("compositionend", { data: "字" }));
  expect(handle.current!.pendingInputWarning()).toBeNull();
});

it("keeps an identifier's underscores as an input method finishes its next word", async () => {
  const { view } = box();
  const insert = (text: string) => {
    const { from, to } = view.state.selection;
    const write = () => view.state.tr.insertText(text, from, to);
    const handled = view.someProp("handleTextInput", (handler) =>
      handler(view, from, to, text, write),
    );
    if (!handled) view.dispatch(write());
  };
  await act(async () => {
    for (const letter of "_my_") insert(letter);
  });
  const composing = vi.spyOn(view, "composing", "get").mockReturnValue(true);
  await act(async () => insert("bian"));
  const caret = view.state.selection.from;
  await act(async () => compose(box(), caret - 4, caret, "变量"));
  composing.mockReturnValue(false);
  view.dom.dispatchEvent(new CompositionEvent("compositionend", { data: "变量" }));
  expect(shown()).toBe("local _my_变量");
  expect(draft.value).toBe(shown());
});

function press(key: string, keyCode: number, repeat = false) {
  box().view.dom.dispatchEvent(
    new KeyboardEvent("keydown", { key, keyCode, repeat, bubbles: true, cancelable: true }),
  );
}

it.each([
  ["Enter", 13],
  ["Escape", 27],
] as const)("does not act twice on the Mac's one %s after a dead key", (key, keyCode) => {
  const dom = box().view.dom;
  const keyEvent = (type: string, code: number, stamp: number, name = key) => {
    const event = new KeyboardEvent(type, {
      key: name,
      keyCode: code,
      bubbles: true,
      cancelable: true,
      isComposing: code === 229,
    });
    Object.defineProperty(event, "timeStamp", { value: stamp });
    dom.dispatchEvent(event);
    return event;
  };
  // Chromium sends a keyup and replays the keydown with the same native timestamp.
  keyEvent("keydown", 229, 100);
  dom.dispatchEvent(new CompositionEvent("compositionend", { data: "´" }));
  keyEvent("keyup", keyCode, 100);
  expect(keyEvent("keydown", keyCode, 100).defaultPrevented).toBe(true);
  keyEvent("keyup", keyCode, 104);
  expect(command).not.toHaveBeenCalled();
  keyEvent("keydown", 13, 105, "Enter");
  expect(command).toHaveBeenCalledOnce();
});

it("keeps the Mac accent picker on the held letter when another window inserts before it", async () => {
  await act(async () => change("cafe", 4));
  // No composition events. macOS keeps the original range even if the caret moves.
  press("e", 69, true);
  box().view.dom.dispatchEvent(new KeyboardEvent("keyup", { key: "e" }));
  await act(async () => change("iced cafe", 4));
  await act(async () => vi.advanceTimersByTimeAsync(150));
  expect(shown()).toBe("cafe");
  await act(async () => {
    box().view.dom.dispatchEvent(new InputEvent("input", { data: "é", inputType: "insertText" }));
    box().view.dispatch(box().state.tr.insertText("é", 4, 5));
  });
  await act(async () => vi.advanceTimersByTimeAsync(60));
  expect(shown()).toBe("iced café");
  expect(draft.value).toBe("iced café");
  expect(draft.cursor).toBe(9);
});

it.each([
  ["Escape", "\u001b"],
  ["Enter", "\r"],
])(
  "keeps the accent without a literal %s when the Mac inserts them together",
  async (key, control) => {
    // In a pop-out Chromium can report a dead key without starting a composition.
    press("Dead", 69);
    press(key, 229);
    const event = new InputEvent("beforeinput", {
      data: `´${control}`,
      inputType: "insertText",
      cancelable: true,
      bubbles: true,
    });
    await act(async () => void box().view.dom.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(true);
    expect(shown()).toBe("local ´");
    expect(command).not.toHaveBeenCalled();
  },
);

it("uses the first Return to dismiss the Mac accent picker, even without a marked selection", async () => {
  await act(async () => change("cafe", 4));
  press("e", 69, true);
  press("Enter", 13);
  expect(command).not.toHaveBeenCalled();
  press("Enter", 13);
  expect(command).toHaveBeenCalledOnce();
});

it.each([
  ["ArrowRight", 39],
  ["ArrowLeft", 37],
] as const)("keeps the Mac accent picker while %s moves through it", async (key, code) => {
  await act(async () => change("cafe", 4));
  press("e", 69, true);
  press(key, code);
  await act(async () => change("iced cafe", 4));
  await act(async () => vi.advanceTimersByTimeAsync(150));
  expect(shown()).toBe("cafe");
  press("Enter", 13);
  expect(command).not.toHaveBeenCalled();
  await act(async () => vi.advanceTimersByTimeAsync(60));
  expect(shown()).toBe("iced cafe");
});

it("sends at once after a held letter that has no accents, and by a click after any", async () => {
  await act(async () => change("hm", 2));
  press("m", 77, true);
  press("Enter", 13);
  expect(command).toHaveBeenCalledOnce();
  await act(async () => change("cafe", 4));
  press("e", 69, true);
  expect(handle.current!.pendingInputWarning()).toBeNull();
});

it("an ordinary repeating letter does not hold up the next change", async () => {
  await act(async () => change("cafe", 4));
  press("e", 69, true);
  box().view.dom.dispatchEvent(new InputEvent("input", { data: "e", inputType: "insertText" }));
  await act(async () => change("iced cafee", 10));
  expect(shown()).toBe("iced cafee");
});

it("a dead key without marked text keeps its place across a draft update", async () => {
  await act(async () => change("caf", 3));
  press("Dead", 69);
  await act(async () => change("iced caf", 3));
  expect(shown()).toBe("caf");
  press("é", 69);
  await act(async () => void box().commands.insertContent("é"));
  await act(async () => vi.advanceTimersByTimeAsync(60));
  expect(shown()).toBe("iced café");
  expect(draft.value).toBe("iced café");
});

it("keeps both the composed word and what other windows wrote meanwhile", async () => {
  const editor = box();
  const composing = vi.spyOn(editor.view, "composing", "get").mockReturnValue(true);
  await act(async () => compose(editor, 7, 7, "にほん"));
  await act(async () => change("local にほん + a"));
  await act(async () => compose(editor, 7, 10, "日本"));
  expect(shown()).toBe("local 日本");
  // Saved right away, so nothing is lost when the box goes away in the middle.
  expect(draft.value).toBe("local 日本 + a");
  expect(handle.current!.readSnapshot().value).toBe("local 日本 + a");
  await act(async () => change("b local 日本 + a"));
  composing.mockReturnValue(false);
  await act(async () => vi.advanceTimersByTimeAsync(50));
  expect(shown()).toBe("b local 日本 + a");
  const { value, expandedCursor } = handle.current!.readSnapshot();
  expect(value.slice(0, expandedCursor)).toBe("b local 日本");
  expect(value.slice(0, draft.cursor)).toBe("b local 日本");
});

it("keeps only the new word when the message was sent from another window", async () => {
  const editor = box();
  const composing = vi.spyOn(editor.view, "composing", "get").mockReturnValue(true);
  await act(async () => compose(editor, 7, 7, "にほん"));
  await act(async () => change(""));
  await act(async () => compose(editor, 7, 10, "日本"));
  expect(draft.value).toBe("日本");
  composing.mockReturnValue(false);
  await act(async () => vi.advanceTimersByTimeAsync(50));
  expect(shown()).toBe("日本");
});

it("swaps to a question's editor only when the word is finished", async () => {
  const editor = box();
  const composing = vi.spyOn(editor.view, "composing", "get").mockReturnValue(true);
  await act(async () => compose(editor, 7, 7, "にほん"));
  await act(async () => show({}));
  await act(async () => vi.advanceTimersByTimeAsync(200));
  expect(box()).toBe(editor);
  await act(async () => compose(editor, 7, 10, "日本"));
  composing.mockReturnValue(false);
  await act(async () => vi.advanceTimersByTimeAsync(50));
  expect(box()).not.toBe(editor);
  expect(shown()).toBe("local 日本");
  expect(box().view.hasFocus()).toBe(true);
});

it("swaps at once when an approval closes the box", async () => {
  const editor = box();
  vi.spyOn(editor.view, "composing", "get").mockReturnValue(true);
  await act(async () => compose(editor, 7, 7, "にほん"));
  await act(async () => show({ disabled: true }));
  expect(box()).not.toBe(editor);
  expect(draft.value).toBe("local にほん");
});
