// @vitest-environment jsdom
import type { Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { serializeEditorDoc } from "~/composer-rich-text-doc";
import { ComposerPromptEditor, type ComposerPromptEditorHandle } from "./ComposerPromptEditor";

const draft = "**before**\n```ts\nconst a = 1;\n```\nafter";
let root: Root;
let container: HTMLDivElement;
const onPaste = vi.fn();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  onPaste.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function mount(value: string) {
  await act(async () =>
    root.render(
      <ComposerPromptEditor
        editorRef={createRef<ComposerPromptEditorHandle>()}
        value={value}
        cursor={0}
        richTextEnabled
        contextRecords={new Map()}
        skills={[]}
        disabled={false}
        placeholder=""
        onChange={() => {}}
        onPaste={onPaste}
      />,
    ),
  );
  return container.querySelector<HTMLElement & { editor: Editor }>(".tiptap")!.editor;
}

/** A browser sends these to the element the selection starts in, not to the whole field. */
async function clipboard(target: Element, type: "paste" | "copy", files: File[] = [], text = "") {
  const data = new Map([["text/plain", text]]);
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(event, {
    clipboardData: {
      files,
      types: [...data.keys()],
      getData: (format: string) => data.get(format) ?? "",
      setData: (format: string, value: string) => data.set(format, value),
      clearData: () => data.clear(),
    },
  });
  await act(async () => void target.dispatchEvent(event));
  return data;
}
const caretInCode = (editor: Editor) =>
  act(async () => {
    let inside = 0;
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === "codeBlock") inside = pos + 1;
    });
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, inside)),
    );
  });

it("attaches a picture pasted while the caret is in a code block", async () => {
  const editor = await mount(draft);
  const picture = new File(["x"], "shot.png", { type: "image/png" });
  await clipboard(editor.view.dom.querySelector("p")!, "paste", [picture]);
  expect(onPaste).toHaveBeenCalledTimes(1);

  await caretInCode(editor);
  const code = editor.view.dom.querySelector("code")!;
  await clipboard(code, "paste", [picture]);
  expect(onPaste).toHaveBeenCalledTimes(2);

  // Text goes into the code as it is.
  await clipboard(code, "paste", [], "let b;\n");
  expect(onPaste).toHaveBeenCalledTimes(2);
  expect(serializeEditorDoc(editor.state.doc).value).toBe(
    draft.replace("const a", "let b;\nconst a"),
  );
});

it("copies the Markdown of a selection that starts in a code block", async () => {
  const editor = await mount("```ts\nconst a = 1;\n```\n**after**\nend");
  await caretInCode(editor);
  await act(async () => {
    const { doc, selection } = editor.state;
    editor.view.dispatch(
      editor.state.tr.setSelection(
        TextSelection.create(doc, selection.from, TextSelection.atEnd(doc).to),
      ),
    );
  });
  const copied = await clipboard(editor.view.dom.querySelector("code")!, "copy");
  expect(copied.get("text/plain")).toBe("```ts\nconst a = 1;\n```\n**after**\nend");
});

it.each(["hello", "one\ntwo"])("puts brackets around all of %j without new lines", async (text) => {
  const editor = await mount(text);
  await act(async () => {
    editor.commands.selectAll();
    const { from, to } = editor.state.selection;
    editor.view.someProp("handleTextInput", (handle) =>
      handle(editor.view, from, to, "(", () => editor.state.tr),
    );
  });
  expect(serializeEditorDoc(editor.state.doc).value).toBe(`(${text})`);
  // The next letter typed replaces what was selected, not the brackets.
  await act(async () => void editor.commands.insertContent("x"));
  expect(serializeEditorDoc(editor.state.doc).value).toBe("(x)");
});
