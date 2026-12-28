// @vitest-environment jsdom
import type { Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { flatToPm, markdownToFlat, serializeEditorDoc } from "~/composer-rich-text-doc";
import { ComposerPromptEditor, type ComposerPromptEditorHandle } from "./ComposerPromptEditor";

const draft = "**before**\n```ts\nconst a = 1;\n```\nafter";
let root: Root;
let container: HTMLDivElement;
const onPaste = vi.fn();
// jsdom measures no text. A focused editor scrolls to its caret, on a slow computer after the test.
Range.prototype.getClientRects = () => Object.assign([], { item: () => null });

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

it("keeps pasted text inside an inline code span, flattening newlines to spaces", async () => {
  const editor = await mount("run `alpha` now");
  let codeStart = 0;
  editor.state.doc.descendants((node, pos) => {
    if (node.isText && node.marks.some((mark) => mark.type.name === "code")) {
      codeStart = pos;
    }
  });
  expect(codeStart).toBeGreaterThan(0);

  // Caret inside inline code: pasting markdown and newlines stays inside the code span.
  await act(async () => {
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, codeStart + 2)),
    );
  });
  const code = editor.view.dom.querySelector("code")!;
  await clipboard(code, "paste", [], "**x**\ny");
  expect(serializeEditorDoc(editor.state.doc).value).toBe("run `al**x** ypha` now");

  // Replacing the entire inline code span's text keeps the code mark intact.
  let spanFrom = 0;
  let spanTo = 0;
  editor.state.doc.descendants((node, pos) => {
    if (node.isText && node.marks.some((mark) => mark.type.name === "code")) {
      spanFrom = pos;
      spanTo = pos + node.nodeSize;
    }
  });
  await act(async () => {
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, spanFrom, spanTo)),
    );
  });
  await clipboard(editor.view.dom.querySelector("code")!, "paste", [], "foo\r\nbar");
  expect(serializeEditorDoc(editor.state.doc).value).toBe("run `foo bar` now");
});

it("uses plain text instead of rich HTML when clipboard files are declined, and respects prevented pastes", async () => {
  const editor = await mount("");
  const html = "<p><strong>Bold</strong> and <em>Italic</em></p>";
  const file = new File(["x"], "image.png", { type: "image/png" });
  const dispatchMixedPaste = async (prevent: boolean) => {
    onPaste.mockImplementationOnce((event: React.ClipboardEvent) => {
      if (prevent) event.preventDefault();
    });
    const data = new Map([
      ["text/plain", "Name\tScore\r\nAlice\t42"],
      ["text/html", html],
    ]);
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.assign(event, {
      clipboardData: {
        files: [file],
        types: [...data.keys(), "Files"],
        getData: (format: string) => data.get(format) ?? "",
        setData: () => {},
        clearData: () => {},
      },
    });
    await act(async () => void editor.view.dom.querySelector("p")!.dispatchEvent(event));
  };

  // Prevented by parent attachment handler: editor must not also insert text.
  await dispatchMixedPaste(true);
  expect(serializeEditorDoc(editor.state.doc).value).toBe("");

  // Declined by parent (Paste as Text or synthetic RTF): editor inserts plain text, not HTML.
  await dispatchMixedPaste(false);
  expect(serializeEditorDoc(editor.state.doc).value).toBe("Name\tScore\nAlice\t42");
  expect(editor.view.dom.querySelector("strong")).toBeNull();
});

it.each([
  { place: "after words", draft: "Fix this: ", caret: 10, pasted: "one\ntwo" },
  { place: "between words", draft: "call(, x)", caret: 5, pasted: "{\n  a: 1,\n}" },
  { place: "in a middle line", draft: "first\nab\nlast", caret: 7, pasted: "one\n\ntwo" },
  { place: "with a last empty line", draft: "Fix this: ", caret: 10, pasted: "one\ntwo\n" },
  { place: "in a list item", draft: "- ab\n- c", caret: 3, pasted: "one\ntwo" },
  { place: "in an empty list item", draft: "- a\n- ", caret: 6, pasted: "\none\ntwo" },
])("joins several pasted lines to the line they are put in, $place", async (scenario) => {
  const editor = await mount(scenario.draft);
  await act(async () => {
    const map = serializeEditorDoc(editor.state.doc);
    const caret = flatToPm(map, markdownToFlat(map, scenario.caret));
    editor.commands.setTextSelection(caret);
  });
  await clipboard(editor.view.dom.querySelector("p")!, "paste", [], scenario.pasted);
  const before = scenario.draft.slice(0, scenario.caret) + scenario.pasted;
  expect(serializeEditorDoc(editor.state.doc).value).toBe(
    before + scenario.draft.slice(scenario.caret),
  );
  // The caret stands behind what was pasted.
  await act(async () => void editor.commands.insertContent("X"));
  expect(serializeEditorDoc(editor.state.doc).value).toBe(
    `${before}X${scenario.draft.slice(scenario.caret)}`,
  );
});

it("puts a pasted list, code block or heading on lines of its own", async () => {
  for (const pasted of ["- a\n- b", "```ts\nlet a;\n```", "## Title\ntext"]) {
    const editor = await mount("Look: ");
    await act(async () => {
      editor.commands.setContent({
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: "Look: " }] }],
      });
      editor.commands.setTextSelection(7);
    });
    await clipboard(editor.view.dom.querySelector("p")!, "paste", [], pasted);
    expect(serializeEditorDoc(editor.state.doc).value).toBe(`Look: \n${pasted}`);
  }
});

it("joins pasted lines onto the remaining text when replacing a selection from an empty line", async () => {
  const editor = await mount("\nhello world");
  await act(async () => {
    const map = serializeEditorDoc(editor.state.doc);
    const from = flatToPm(map, markdownToFlat(map, 0));
    const to = flatToPm(map, markdownToFlat(map, 6));
    editor.commands.setTextSelection({ from, to });
  });
  await clipboard(editor.view.dom.querySelector("p")!, "paste", [], "one\ntwo");
  expect(serializeEditorDoc(editor.state.doc).value).toBe("one\ntwo world");
});

it("strips terminal ANSI color codes, BOM, and Unicode line separators on paste", async () => {
  const editor = await mount("");
  await clipboard(
    editor.view.dom.querySelector("p")!,
    "paste",
    [],
    "\uFEFF\u001B[31mERROR\u001B[0m: line1\u2028\u001B]8;;https://example.com\u0007link\u001B]8;;\u0007\u2029literal \\x1b[31m",
  );
  expect(serializeEditorDoc(editor.state.doc).value).toBe("ERROR: line1\nlink\nliteral \\x1b[31m");
});

it.each([
  ["a code block", "```json\n\n```", "pre", 0, "```json\nTEXT\n```"],
  ["inline code", "run `x` now", "code", 1, "run `TEXT` now"],
])("pastes the characters into %s as they were", async (_name, draft, selector, length, result) => {
  const editor = await mount(draft);
  const code = editor.view.dom.querySelector(selector)!;
  const position = selector === "pre" ? 1 : editor.view.posAtDOM(code, 0);
  await act(async () => {
    editor.view.dispatch(
      editor.state.tr.setSelection(
        TextSelection.create(editor.state.doc, position, position + length),
      ),
    );
  });
  const text = '\uFEFF{"s":"a\u2028b\u2029c\u001B[31m"}';
  await clipboard(code, "paste", [], text);
  expect(serializeEditorDoc(editor.state.doc).value).toBe(result.replace("TEXT", text));
});

it.each([
  ["1. a| b\n2. c", "1. a\nCODE\nX b\n2. c"],
  ["1. a\n2. |b\n3. c", "1. a\nCODE\n2. Xb\n3. c"],
  ["- |", "- \nCODE\nX"],
  ["> a|\n> b", "> a\nCODE\nX\n> b"],
  ["- [x] |keep", "CODE\n- [x] Xkeep"],
  ["- top\n  * a|b", "- top\n  * a\nCODE\nXb"],
  ["> a\n> |b", "> a\nCODE\n> Xb"],
])("keeps a pasted code block intact at the caret in %j", async (marked, expected) => {
  const value = marked.replace("|", "");
  const editor = await mount(value);
  await act(async () => {
    const map = serializeEditorDoc(editor.state.doc);
    editor.commands.setTextSelection(flatToPm(map, markdownToFlat(map, marked.indexOf("|"))));
  });
  const code = "```ts\nconst x = 3;\n```";
  await clipboard(editor.view.dom, "paste", [], code);
  expect(editor.view.dom.querySelector("pre")?.textContent).toContain("const x = 3;");
  await act(async () => void editor.commands.insertContent("X"));
  expect(serializeEditorDoc(editor.state.doc).value).toBe(expected.replace("CODE", code));
  await act(async () => void editor.commands.undo());
  await act(async () => void editor.commands.undo());
  expect(serializeEditorDoc(editor.state.doc).value).toBe(value);
});
