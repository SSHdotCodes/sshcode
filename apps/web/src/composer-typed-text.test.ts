// @vitest-environment jsdom
import { Editor } from "@tiptap/core";
import { describe, expect, it } from "vite-plus/test";

import {
  buildDocJson,
  ComposerCodeExtension,
  ComposerStarterKit,
  ComposerUnderscoreExtension,
  serializeEditorDoc,
} from "./composer-rich-text-doc";

/**
 * Types `text` letter by letter, as a person does, and returns what would be sent. Given `pieces`,
 * each arrives in one go, as from dictation, a text replacement or a snippet tool.
 */
function type(text: string, pieces: readonly string[] = [...text]) {
  const editor = new Editor({
    element: document.createElement("div"),
    extensions: [
      ComposerStarterKit.configure({
        blockquote: false,
        bulletList: false,
        code: false,
        codeBlock: false,
        heading: false,
        horizontalRule: false,
        link: false,
        listItem: false,
        orderedList: false,
        trailingNode: false,
        underline: false,
      }),
      ComposerUnderscoreExtension,
      ComposerCodeExtension,
    ],
    content: buildDocJson("", (name) => ({ label: name, description: null })),
  });
  for (const piece of pieces) {
    const { from, to } = editor.state.selection;
    const insert = () => editor.state.tr.insertText(piece, from, to);
    const handled = editor.view.someProp("handleTextInput", (handle) =>
      handle(editor.view, from, to, piece, insert),
    );
    if (!handled) editor.view.dispatch(insert());
  }
  const typed = { sent: serializeEditorDoc(editor.state.doc).value, html: editor.getHTML() };
  editor.destroy();
  return typed;
}

describe("typed text", () => {
  it.each([
    "2 * 3 * 4",
    "rm *.log *.tmp",
    "Rename *.ts files and `*.md` files",
    "fix *args and `**kwargs`",
    "**kwargs and **opts",
    "SELECT * FROM a, b * c",
    "see *ptr and *it* and p*",
    "int *a, *b;",
    "x ~~ y ~~ z",
    "use _foo and _bar x",
    "use _my_var and __init__py",
    "`_a` and `_b`",
    "__a *b*__c",
    "__a ~~b~~__c",
    "__a `b`__c",
    "**a `b`** hello",
    "___a___b",
  ])("sends %j as it was typed", (text) => {
    expect(type(text).sent).toBe(text);
  });

  it.each([
    ["*it*", "<em>it</em>"],
    ["**bold**", "<strong>bold</strong>"],
    ["_it_ too", "<em>it</em> too"],
    ["__init__.py", "<strong>init</strong>.py"],
    ["a ~~gone~~", "a <s>gone</s>"],
    ["say `code`", "say <code>code</code>"],
  ])("still styles %j", (text, html) => {
    expect(type(text)).toEqual({ sent: text, html: `<p>${html}</p>` });
  });

  it.each([
    [["Run `npm test`"]],
    [["`npm test`"]],
    [["Run ", "`npm test`"]],
    [["Run `npm ", "test`"]],
    [["It is **very bold**"]],
    [["**bo", "ld**"]],
    [["It is *it*"]],
    [["a ~~gone~~"]],
    [["see __init__"]],
    [["_it_"]],
    [[..."use _my_", "variable"]],
    [[..."__name__", "变量"]],
    [[..."_a_", "\u0301"]],
  ])("keeps %j when each piece arrives in one go", (pieces) => {
    const text = pieces.join("");
    expect(type(text, pieces).sent).toBe(text);
  });
});
