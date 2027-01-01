// @vitest-environment jsdom
import type { ComponentProps } from "react";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useComposerDraftStore } from "../composerDraftStore";

import type { Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { act, createRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { serializeEditorDoc } from "~/composer-rich-text-doc";
import { ComposerPromptEditor, type ComposerPromptEditorHandle } from "./ComposerPromptEditor";

const recording = vi.hoisted(() => ({ enabled: false }));
vi.mock("~/hooks/usePrivacyMode", async () => {
  const { privacyLabel } = await import("@t3tools/client-runtime/privacy");
  return {
    ...(await import("~/test/namesShown")),
    usePrivacyLabel: () => privacyLabel.bind(null, recording.enabled),
  };
});

const draft =
  "> **Assistant and reasoning text still save intermediate full snapshots**, using the existing 50 ms batching. Compaction still preserves their `turn-item.updated` events. [Code](/Users/yashsingh/p/projects/t3code/apps/server/src/orchestration-v2/ProjectionMaintenance.ts:235)";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  recording.enabled = false;
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function mountEditor(
  value: string,
  richTextEnabled = true,
  onChange: ComponentProps<typeof ComposerPromptEditor>["onChange"] = () => {},
  historyKey?: string,
  editorRef = createRef<ComposerPromptEditorHandle>(),
) {
  await act(async () =>
    root.render(
      <ComposerPromptEditor
        historyKey={historyKey}
        editorRef={editorRef}
        value={value}
        cursor={0}
        richTextEnabled={richTextEnabled}
        contextRecords={new Map()}
        skills={[]}
        disabled={false}
        placeholder=""
        onChange={onChange}
        onPaste={() => {}}
      />,
    ),
  );
  const element = container.querySelector<HTMLElement & { editor: Editor }>(".tiptap");
  if (!element) throw new Error("Composer did not mount");
  return element.editor;
}

function press(editor: Editor, key: string, options: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, cancelable: true, ...options });
  const handled = editor.view.props.handleKeyDown?.(editor.view, event);
  expect(event.defaultPrevented).toBe(Boolean(handled));
  return handled;
}

it("keeps Up before the opening bold marker in a quote, including while typing", async () => {
  const editor = await mountEditor(draft);
  const position = editor.state.selection.from;
  await act(async () => {
    editor.view.focus();
    expect(press(editor, "ArrowUp")).toBe(true);
    expect(editor.state.selection.from).toBe(position);
    editor.view.updateState(editor.state);
    const marker = editor.view.dom.querySelector(".composer-rich-marker");
    const caret = window.getSelection()?.getRangeAt(0);
    if (!marker || !caret) throw new Error("Caret or bold marker is missing");
    const markerRange = document.createRange();
    markerRange.selectNode(marker);
    expect(caret.compareBoundaryPoints(Range.START_TO_START, markerRange)).toBeLessThanOrEqual(0);
    // A repeated Up stays at the outside stop, ready for native navigation.
    expect(press(editor, "ArrowUp")).toBe(false);
    editor.commands.insertContent("x");
  });
  expect(serializeEditorDoc(editor.state.doc).value).toBe(draft.replace("> **", "> x**"));
});

it("keeps Down after a closing marker, including while typing", async () => {
  const editor = await mountEditor("> **bold**");
  await act(async () => {
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.atEnd(editor.state.doc)));
    expect(press(editor, "ArrowDown")).toBe(true);
    expect(press(editor, "ArrowDown")).toBe(false);
    editor.commands.insertContent("x");
  });
  expect(serializeEditorDoc(editor.state.doc).value).toBe("> **bold**x");
});

it("leaves vertical navigation between paragraphs to the browser", async () => {
  const editor = await mountEditor("**first**\n**second**");
  await act(async () => {
    const first = editor.state.doc.child(0);
    editor.commands.setTextSelection(first.nodeSize + 1);
    expect(press(editor, "ArrowUp")).toBe(false);
    editor.commands.setTextSelection(first.nodeSize - 1);
    expect(press(editor, "ArrowDown")).toBe(false);
  });
});

it("lets prompt history pass a recalled code block without adding blank lines", async () => {
  const ref = createRef<ComposerPromptEditorHandle>();
  const editor = await mountEditor("```js\nx\ny\n```", true, undefined, undefined, ref);
  await act(async () => editor.view.focus());
  expect(ref.current?.isCaretOnVisualEdge("start")).toBe(true);
  expect(ref.current?.isCaretOnVisualEdge("end")).toBe(false);
  await act(async () => {
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.atEnd(editor.state.doc)));
  });
  expect(ref.current?.isCaretOnVisualEdge("start")).toBe(false);
  expect(ref.current?.isCaretOnVisualEdge("end")).toBe(true);
});

it.each([
  { shiftKey: true },
  { altKey: true },
  { metaKey: true },
  { ctrlKey: true },
  { isComposing: true },
  { keyCode: 229 },
])("preserves modified Up behavior for %j", async (options) => {
  const editor = await mountEditor(draft);
  await act(async () => {
    expect(press(editor, "ArrowUp", options)).toBe(false);
    editor.commands.insertContent("x");
  });
  expect(serializeEditorDoc(editor.state.doc).value).toBe(draft.replace("> **", "> **x"));
});

it("leaves literal Markdown navigation to the browser in plain mode", async () => {
  const editor = await mountEditor(draft, false);
  await act(async () => {
    editor.commands.setTextSelection(5);
    expect(press(editor, "ArrowUp")).toBe(false);
    editor.commands.insertContent("x");
  });
  expect(serializeEditorDoc(editor.state.doc).value).toBe(draft.replace("> **", "> **x"));
});

it("keeps a controlled composer caret stable while typing a GitHub URL, then chips its separator", async () => {
  function ControlledComposer() {
    const [draft, setDraft] = useState({ value: "", cursor: 0 });
    return (
      <ComposerPromptEditor
        editorRef={createRef<ComposerPromptEditorHandle>()}
        {...draft}
        richTextEnabled
        contextRecords={new Map()}
        skills={[]}
        disabled={false}
        placeholder=""
        onChange={(value, cursor) => setDraft({ value, cursor })}
        onPaste={() => {}}
      />
    );
  }
  await act(async () => root.render(<ControlledComposer />));
  const editor = container.querySelector<HTMLElement & { editor: Editor }>(".tiptap")!.editor;
  const url = "https://github.com/owner/repo/blob/main/src/file.ts?q=one#L1";
  for (const char of url) {
    await act(async () => editor.view.dispatch(editor.state.tr.insertText(char)));
    expect(editor.state.doc.firstChild?.firstChild?.isText).toBe(true);
    expect(editor.state.selection.from).toBe(serializeEditorDoc(editor.state.doc).value.length + 1);
  }
  await act(async () => editor.view.dispatch(editor.state.tr.insertText(" ")));
  expect(editor.state.doc.firstChild?.firstChild?.type.name).toBe("composer-github-link");
  expect(editor.state.selection.from).toBe(3);
  expect(serializeEditorDoc(editor.state.doc).value).toBe(`${url} `);
});

it("keeps a file link intact behind the private composer chip and its accessible name", async () => {
  recording.enabled = true;
  const url = "https://github.com/owner/repo/blob/main/hidden.ts";
  const editor = await mountEditor("");
  await act(async () => editor.view.dispatch(editor.state.tr.insertText(url + " ")));
  const chip = container.querySelector<HTMLAnchorElement>("a")!;
  expect(chip.href).toBe(url);
  expect(chip.textContent).toMatch(/^Site /);
  expect(chip.getAttribute("aria-label")).toBe(`Open ${chip.textContent}`);
  expect(serializeEditorDoc(editor.state.doc).value).toBe(`${url} `);
});

it("leaves a typed end-of-text GitHub URL as text when focus leaves", async () => {
  const editor = await mountEditor("");
  const url = "https://github.com/owner/repo";
  await act(async () => {
    editor.view.dispatch(editor.state.tr.insertText(url));
    editor.view.dom.dispatchEvent(new FocusEvent("blur"));
  });
  // The composer's parse leaves it text too; a chip here would disagree with it.
  expect(editor.state.doc.firstChild?.firstChild?.isText).toBe(true);
  expect(serializeEditorDoc(editor.state.doc).value).toBe(url);
});

it("moves the caret without publishing a draft and still saves the following edit", async () => {
  const ref = scopeThreadRef(
    EnvironmentId.make("cursor-perf-test"),
    ThreadId.make("cursor-perf-test"),
  );
  const store = useComposerDraftStore.getState();
  store.setPrompt(ref, "hello");
  const notify = vi.fn();
  const unsubscribe = useComposerDraftStore.subscribe(notify);
  try {
    const editor = await mountEditor("hello", true, (value) => store.setPrompt(ref, value));
    notify.mockClear();
    const before = useComposerDraftStore.getState();
    await act(async () => {
      editor.commands.setTextSelection(2);
      editor.commands.setTextSelection(4);
      editor.commands.setTextSelection(3);
    });
    expect(editor.state.selection.from).toBe(3);
    expect(useComposerDraftStore.getState()).toBe(before);
    expect(notify).not.toHaveBeenCalled();
    await act(async () => {
      editor.commands.insertContent("!");
    });
    expect(useComposerDraftStore.getState().getComposerDraft(ref)?.prompt).toBe("he!llo");
    expect(notify).toHaveBeenCalledTimes(1);
  } finally {
    unsubscribe();
    store.clearComposerContent(ref);
  }
});

it("restores undo and redo after a chat is evicted, never borrowing another chat's draft", async () => {
  const show = (key: string, value: string) => mountEditor(value, true, undefined, key);
  const leave = () => act(async () => root.render(null));
  const editor = await show("local/one", "hello");
  await act(async () => {
    editor.commands.insertContentAt(6, " there");
    editor.commands.deleteRange({ from: 6, to: 12 });
    editor.commands.undo();
  });
  expect(editor.getText()).toBe("hello there");
  await leave();
  const other = await show("remote/one", "hello there");
  expect(other.can().undo()).toBe(false);
  await leave();
  const restored = await show("local/one", "hello there");
  await act(async () => {
    restored.commands.undo();
  });
  expect(restored.getText()).toBe("hello");
  await act(async () => {
    restored.commands.redo();
    expect(restored.getText()).toBe("hello there");
    restored.commands.redo();
  });
  expect(restored.getText()).toBe("hello");
  await leave();
  const changed = await show("local/one", "remote update");
  expect(changed.can().undo()).toBe(false);
});

it("bounds retained undo entries and skips oversized deleted text", async () => {
  const show = (key: string, value: string) => mountEditor(value, false, undefined, key);
  const editor = await show("limit", "a");
  await act(async () => {
    for (let i = 0; i < 50; i++) editor.commands.setContent("a" + i);
  });
  await act(async () => root.render(null));
  const restored = await show("limit", "a49");
  let count = 0;
  await act(async () => {
    while (count < 51 && restored.commands.undo()) count++;
  });
  expect(count).toBe(32);
  expect(restored.getText()).toBe("a17");
  await act(async () => root.render(null));
  const large = await show("big", "界".repeat(90_000));
  await act(async () => {
    large.commands.clearContent();
  });
  await act(async () => root.render(null));
  const empty = await show("big", "");
  expect(empty.can().undo()).toBe(false);
});

it("goes on in the new editor when a draft becomes a chat", async () => {
  const draftEditor = await mountEditor("", true, undefined, "draft");
  await act(async () => draftEditor.view.focus());
  const chatEditor = await mountEditor("", true, undefined, "chat");
  expect(chatEditor).not.toBe(draftEditor);
  expect(document.activeElement).toBe(chatEditor.view.dom);
});

it("goes on in the message after a question took its place", async () => {
  const before = await mountEditor("", true, undefined, "chat");
  await act(async () => before.view.focus());
  // Whoever is typing as a question arrives goes on in its answer, so no letter is lost.
  const answer = await mountEditor("");
  expect(document.activeElement).toBe(answer.view.dom);
  const editor = await mountEditor("", true, undefined, "chat");
  expect(document.activeElement).toBe(editor.view.dom);
});

it("leaves the focus with whatever took it while the editor changed", async () => {
  const draftEditor = await mountEditor("", true, undefined, "draft");
  await act(async () => draftEditor.view.focus());
  const search = document.body.appendChild(document.createElement("input"));
  search.focus();
  await mountEditor("", true, undefined, "chat");
  expect(document.activeElement).toBe(search);
  search.remove();
});

it("suppresses triggers and defers controlled rewrites during IME composition, and isolates IME Escape", async () => {
  const prevGetClientRects = Range.prototype.getClientRects;
  const prevGetBoundingClientRect = Range.prototype.getBoundingClientRect;
  Range.prototype.getClientRects = () => Object.assign([], { item: () => null });
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  try {
    const onChange = vi.fn();
    const render = (value: string, cursor = value.length) =>
      act(async () =>
        root.render(
          <ComposerPromptEditor
            editorRef={createRef<ComposerPromptEditorHandle>()}
            value={value}
            cursor={cursor}
            richTextEnabled
            contextRecords={new Map()}
            skills={[]}
            disabled={false}
            placeholder=""
            onChange={onChange}
            onPaste={() => {}}
          />,
        ),
      );
    await render("");
    const editor = container.querySelector<HTMLElement & { editor: Editor }>(".tiptap")!.editor;
    const composing = vi.spyOn(editor.view, "composing", "get").mockReturnValue(true);

    await act(async () => {
      editor.view.focus();
      editor.view.dispatch(editor.state.tr.insertText("/cl"));
    });
    expect(onChange).toHaveBeenLastCalledWith("/cl", 3, 3, true, []);

    // Escape during composition must not bubble to dialogs or stop handlers, and must not preventDefault.
    const parentEscape = vi.fn();
    container.addEventListener("keydown", parentEscape);
    const esc = new KeyboardEvent("keydown", {
      key: "Escape",
      keyCode: 229,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      editor.view.dom.dispatchEvent(esc);
    });
    container.removeEventListener("keydown", parentEscape);
    expect(parentEscape).not.toHaveBeenCalled();
    expect(esc.defaultPrevented).toBe(false);

    // A controlled store rewrite arriving mid-composition must wait until composition ends.
    await render("remote edit");
    expect(serializeEditorDoc(editor.state.doc).value).toBe("/cl");

    composing.mockReturnValue(false);
    await act(async () => {
      editor.view.dom.dispatchEvent(new Event("compositionend"));
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    expect(serializeEditorDoc(editor.state.doc).value).toBe("remote edit");
  } finally {
    Range.prototype.getClientRects = prevGetClientRects;
    Range.prototype.getBoundingClientRect = prevGetBoundingClientRect;
  }
});
