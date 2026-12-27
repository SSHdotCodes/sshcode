import { Editor, Node, type Extensions, type JSONContent } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { TextSelection } from "@tiptap/pm/state";
import { expect, it, vi } from "vite-plus/test";

import { serializeEditorDoc } from "../composer-rich-text-doc";
import { formatInlineContextReference } from "../lib/composerContextReferences";
import { captureComposerAttachmentInsertion } from "./composerAttachmentInsertion";

const image = { kind: "image", contextId: "image_pending", label: "picture.png" } as const;

function createEditor(content: JSONContent, extensions: Extensions = []) {
  const editor = new Editor({
    extensions: [
      StarterKit.configure({ trailingNode: false }),
      Node.create({
        name: "composer-context-reference",
        group: "inline",
        inline: true,
        atom: true,
        addAttributes: () => ({
          kind: { default: "" },
          contextId: { default: "" },
          label: { default: "" },
          source: { default: "" },
        }),
      }),
      ...extensions,
    ],
    content,
  });
  editor.view.updateState(editor.state.reconfigure({ plugins: editor.extensionManager.plugins }));
  return editor;
}

it.each([
  { name: "continued typing", selected: "", insertedBefore: "" },
  { name: "replaced selected text", selected: "selected", insertedBefore: "" },
  { name: "an edit before the paste point", selected: "", insertedBefore: "prefix " },
])("keeps the paste point and current caret after $name", ({ selected, insertedBefore }) => {
  const editor = createEditor({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text: `Before ${selected}` }] }],
  });
  try {
    // Headless Tiptap has no mounted view, so its lifecycle getter reports destroyed.
    using _alive = vi.spyOn(editor, "isDestroyed", "get").mockReturnValue(false);
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 8, 8 + selected.length)),
    );
    const insertion = captureComposerAttachmentInsertion(editor);
    if (insertedBefore) editor.view.dispatch(editor.state.tr.insertText(insertedBefore, 1));
    editor.view.dispatch(editor.state.tr.insertText("yaz"));
    expect(insertion.insert([image])).toBe(true);
    expect(serializeEditorDoc(editor.state.doc).value).toContain(
      formatInlineContextReference(image),
    );
    insertion.dispose();
    editor.view.dispatch(editor.state.tr.insertText("maya"));

    expect(serializeEditorDoc(editor.state.doc).value).toBe(
      `${insertedBefore}Before ${formatInlineContextReference(image)} yazmaya`,
    );
  } finally {
    editor.destroy();
  }
});

it.each([
  ["text", 8, "Before "],
  ["the whole message", 1, ""],
])(
  "puts the caret behind a picture pasted over %s, so typing goes on there",
  (_, start, before) => {
    const editor = createEditor({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "Before selected" }] }],
    });
    try {
      using _alive = vi.spyOn(editor, "isDestroyed", "get").mockReturnValue(false);
      editor.view.dispatch(
        editor.state.tr.setSelection(TextSelection.create(editor.state.doc, start, 16)),
      );
      expect(captureComposerAttachmentInsertion(editor).insert([image])).toBe(true);
      editor.view.dispatch(editor.state.tr.insertText("maya"));
      expect(serializeEditorDoc(editor.state.doc).value).toBe(
        `${before}${formatInlineContextReference(image)} maya`,
      );
    } finally {
      editor.destroy();
    }
  },
);

it("gives up the paste point when the prompt is replaced wholesale", () => {
  const editor = createEditor({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text: "Hello world" }] }],
  });
  try {
    using _alive = vi.spyOn(editor, "isDestroyed", "get").mockReturnValue(false);
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 7)));
    const insertion = captureComposerAttachmentInsertion(editor);
    editor.commands.setContent(
      {
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "Hello world @src/a.ts" }] },
        ],
      },
      { emitUpdate: false },
    );
    expect(insertion.insert([image])).toBe(false);
    expect(serializeEditorDoc(editor.state.doc).value).toBe("Hello world @src/a.ts");
  } finally {
    editor.destroy();
  }
});

it("keeps a pending image reference as text inside a code block", () => {
  const editor = createEditor({
    type: "doc",
    content: [{ type: "codeBlock", content: [{ type: "text", text: "Before " }] }],
  });
  try {
    using _alive = vi.spyOn(editor, "isDestroyed", "get").mockReturnValue(false);
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.atEnd(editor.state.doc)));
    const insertion = captureComposerAttachmentInsertion(editor);
    editor.view.dispatch(editor.state.tr.insertText("yaz"));
    expect(insertion.insert([image])).toBe(true);
    editor.view.dispatch(editor.state.tr.insertText("maya"));
    expect(editor.state.doc.childCount).toBe(1);
    expect(editor.state.doc.firstChild?.type.name).toBe("codeBlock");
    expect(editor.state.doc.firstChild?.textContent).toBe(
      `Before ${formatInlineContextReference(image)} yazmaya`,
    );
  } finally {
    editor.destroy();
  }
});

it.each([
  { finishesFirst: "first", before: "Before ", after: "" },
  { finishesFirst: "second", before: "Before ", after: "" },
  { finishesFirst: "first", before: "Compare", after: " screenshots" },
])(
  "keeps two pastes at $before|$after in paste order when the $finishesFirst image prepares first",
  ({ finishesFirst, before, after }) => {
    const editor = createEditor({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: before + after }] }],
    });
    try {
      using _alive = vi.spyOn(editor, "isDestroyed", "get").mockReturnValue(false);
      editor.view.dispatch(
        editor.state.tr.setSelection(TextSelection.create(editor.state.doc, before.length + 1)),
      );
      const firstImage = { ...image, contextId: "image_first", label: "first.png" };
      const secondImage = { ...image, contextId: "image_second", label: "second.png" };
      const first = captureComposerAttachmentInsertion(editor);
      const second = captureComposerAttachmentInsertion(editor);
      if (finishesFirst === "second") expect(second.insert([secondImage])).toBe(true);
      expect(first.insert([firstImage])).toBe(true);
      if (finishesFirst === "first") expect(second.insert([secondImage])).toBe(true);

      expect(serializeEditorDoc(editor.state.doc).value).toBe(
        `${before.trimEnd()} ${formatInlineContextReference(firstImage)} ${formatInlineContextReference(secondImage)} ${after.trimStart()}`,
      );
    } finally {
      editor.destroy();
    }
  },
);

it.each([
  { name: "a divider", above: { type: "horizontalRule" }, text: "---" },
  {
    name: "a code block",
    above: { type: "codeBlock", content: [{ type: "text", text: "code" }] },
    text: "```\ncode\n```",
  },
  {
    name: "a divider that is still being typed",
    above: { type: "paragraph", content: [{ type: "text", text: "---" }] },
    text: "---",
    caretOnItsLine: true,
  },
])("keeps $name when a reference lands below it", ({ above, text, caretOnItsLine }) => {
  const editor = createEditor({
    type: "doc",
    content: caretOnItsLine ? [above] : [above, { type: "paragraph" }],
  });
  try {
    using _alive = vi.spyOn(editor, "isDestroyed", "get").mockReturnValue(false);
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.atEnd(editor.state.doc)));
    expect(captureComposerAttachmentInsertion(editor).insert([image])).toBe(true);
    expect(serializeEditorDoc(editor.state.doc).value).toBe(
      `${text}\n${formatInlineContextReference(image)} `,
    );
    expect(editor.state.doc.childCount).toBe(2);
  } finally {
    editor.destroy();
  }
});
