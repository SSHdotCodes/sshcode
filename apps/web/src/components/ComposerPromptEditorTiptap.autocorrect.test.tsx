// @vitest-environment jsdom
import type { Editor } from "@tiptap/core";
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { ComposerPromptEditor, type ComposerPromptEditorHandle } from "./ComposerPromptEditor";

const corrector = vi.hoisted(() => ({
  learned: [] as string[],
  /** What the model waits for before it answers. */
  ready: Promise.resolve(),
  learnWord(word: string) {
    this.learned.push(word);
  },
  async correct(request: { text: string; wordStart: number; wordEnd: number }) {
    const original = request.text.slice(request.wordStart, request.wordEnd);
    await corrector.ready;
    const replacement = ({ swiycjed: "switched", nacl: "back" } as Record<string, string>)[
      original
    ];
    return replacement
      ? { start: request.wordStart, end: request.wordEnd, original, replacement, confidence: 0.9 }
      : null;
  },
}));

vi.mock("./composerAutocorrectLoader", () => ({
  getComposerAutocorrector: () => corrector,
  refreshComposerPersonalWords: () => {},
  rememberLearnedWord: () => {},
}));

let root: Root;
let container: HTMLDivElement;
let onChange: ReturnType<
  typeof vi.fn<
    (
      nextValue: string,
      nextCursor: number,
      expandedCursor: number,
      cursorAdjacentToMention: boolean,
      contextIds: string[],
    ) => void
  >
>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Element.prototype.scrollIntoView = vi.fn();
  Range.prototype.getClientRects = () => Object.assign([], { item: () => null });
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  onChange =
    vi.fn<
      (
        nextValue: string,
        nextCursor: number,
        expandedCursor: number,
        cursorAdjacentToMention: boolean,
        contextIds: string[],
      ) => void
    >();
  localStorage.clear();
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function mount(
  autocorrectEnabled: boolean,
  editorRef = createRef<ComposerPromptEditorHandle>(),
) {
  await act(async () =>
    root.render(
      <ComposerPromptEditor
        editorRef={editorRef}
        value=""
        cursor={0}
        richTextEnabled
        autocorrectEnabled={autocorrectEnabled}
        contextRecords={new Map()}
        skills={[]}
        disabled={false}
        placeholder=""
        onChange={onChange}
        onPaste={() => {}}
      />,
    ),
  );
  const editor = container.querySelector<HTMLElement & { editor: Editor }>(".tiptap")!.editor;
  await act(async () => {
    editor.view.focus();
  });
  return editor;
}

async function type(editor: Editor, text: string) {
  await act(async () => {
    for (const character of text) {
      const view = editor.view;
      const { from, to } = view.state.selection;
      const handled = view.someProp("handleTextInput", (handler) =>
        handler(view, from, to, character, () => view.state.tr.insertText(character, from, to)),
      );
      if (!handled) view.dispatch(view.state.tr.insertText(character, from, to));
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("composer autocorrect", () => {
  it("fixes typos as the user types and reports the fixed prompt", async () => {
    const editor = await mount(true);
    await type(editor, "i swiycjed it nacl ");
    expect(editor.getText()).toBe("i switched it back ");
    expect(onChange).toHaveBeenLastCalledWith(
      "i switched it back ",
      expect.any(Number),
      expect.any(Number),
      expect.any(Boolean),
      [],
    );
  });

  // The held message was no longer the one Enter was pressed for, so it was never sent.
  it("leaves a message alone that waits to be sent, and goes on with the words after it", async () => {
    let answer = () => {};
    corrector.ready = new Promise((resolve) => (answer = resolve));
    const editorRef = createRef<ComposerPromptEditorHandle>();
    const editor = await mount(true, editorRef);
    await type(editor, "i swiycjed it");
    act(() => editorRef.current?.keepWordsAsTyped());
    answer();
    await type(editor, "");
    expect(editor.getText()).toBe("i swiycjed it");

    await type(editor, " nacl ");
    expect(editor.getText()).toBe("i swiycjed it back ");
  });

  it("leaves typing alone when the setting is off", async () => {
    const editor = await mount(false);
    await type(editor, "i swiycjed ");
    expect(editor.getText()).toBe("i swiycjed ");
  });
});

describe("words in underscores", () => {
  it.each(["call __init__ first", "the _old_ one", "__a__ and **b** and *c*"])(
    "sends %s as it was typed",
    async (text) => {
      const editor = await mount(false);
      await type(editor, text);
      // Styled in the box, as before.
      expect(editor.getText()).toBe(text.replaceAll(/[_*]/g, ""));
      expect(onChange.mock.lastCall?.[0]).toBe(text);
    },
  );
});
