// @vitest-environment jsdom
import type { Editor } from "@tiptap/core";
import type { Node } from "@tiptap/pm/model";
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { ComposerPromptEditor, type ComposerPromptEditorHandle } from "./ComposerPromptEditor";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // jsdom has no layout; the caret is scrolled into view as it moves.
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  Reflect.deleteProperty(Range.prototype, "getClientRects");
  Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
  vi.unstubAllGlobals();
});

/** The message box of a chat, or the same box while it takes the answer to a question. */
async function show(historyKey: string | undefined, value: string, cursor: number) {
  await act(async () =>
    root.render(
      <ComposerPromptEditor
        editorRef={createRef<ComposerPromptEditorHandle>()}
        historyKey={historyKey}
        value={value}
        cursor={cursor}
        richTextEnabled
        contextRecords={new Map()}
        skills={[]}
        disabled={false}
        placeholder=""
        onChange={() => {}}
        onPaste={() => {}}
      />,
    ),
  );
  return container.querySelector<HTMLElement & { editor: Editor }>(".tiptap")!;
}

it("keeps the caret of someone typing when a question takes over the box, and when it goes", async () => {
  const message = await show("chat", "half a sentence", 6);
  await act(async () => message.focus());

  const answer = await show(undefined, "half a sentence", 6);
  expect(answer).not.toBe(message);
  expect(document.activeElement).toBe(answer);
  expect(answer.editor.state.selection.from).toBe(7);

  const after = await show("chat", "half a sentence", 6);
  expect(document.activeElement).toBe(after);
});

it("does not take the focus from elsewhere", async () => {
  await show("chat", "", 0);
  await show(undefined, "", 0);
  expect(document.activeElement).toBe(document.body);
});

it("opts the message box out of browser and password-manager autofill", async () => {
  const editor = await show("chat", "", 0);
  expect(editor.getAttribute("autocomplete")).toBe("off");
  expect(editor.hasAttribute("data-1p-ignore")).toBe(true);
  expect(editor.hasAttribute("data-bwignore")).toBe(true);
  expect(editor.getAttribute("data-lpignore")).toBe("true");
  expect(editor.getAttribute("data-form-type")).toBe("other");
});

it("keeps a chip that was clicked to open it when the person types on", async () => {
  const source = "look at [photo.jpg](/work/photo.jpg) please";
  const editor = (await show("chat", source, 0)).editor;
  let chip: { readonly node: Node; readonly pos: number } | undefined;
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === "composer-mention") chip = { node, pos };
  });
  const { node, pos } = chip!;

  const click = new MouseEvent("mouseup", { button: 0 });
  await act(async () => {
    const handled = editor.view.someProp("handleClickOn", (handle) =>
      handle(editor.view, pos, node, pos, click, true),
    );
    // Without a handler the editor selects the whole chip, and the next letter replaces it.
    if (!handled) editor.commands.setNodeSelection(pos);
    editor.view.dispatch(editor.state.tr.insertText(" now"));
  });

  expect(editor.state.doc.nodeAt(pos)?.attrs.path).toBe("/work/photo.jpg");
  expect(editor.state.doc.textContent).toBe("look at  now please");
  expect(document.activeElement).toBe(editor.view.dom);
});

it("turns an open mention into a private label without rewriting the draft", async () => {
  const { __setClientSettingsForTests } = await import("../hooks/useSettings");
  const { DEFAULT_CLIENT_SETTINGS } = await import("@t3tools/contracts/settings");
  const { receiveWindowMessage } = await import("../chatWindow/windowMessages");
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  const node = await show("chat", "see [zuqfile.jpg](/zuqfolder/zuqfile.jpg) please", 0);
  const chip = () => node.querySelector<HTMLElement>("[data-composer-mention-chip]")!;
  expect(chip().textContent).toContain("zuqfile.jpg");
  await act(async () =>
    receiveWindowMessage({ type: "settings", patch: { screenRecordingPrivacy: true } }),
  );
  expect(chip().textContent).not.toMatch(/zuq/i);
  expect(chip().ariaLabel).not.toMatch(/zuq/i);
  expect(node.editor.state.doc.firstChild?.child(1).attrs.path).toBe("/zuqfolder/zuqfile.jpg");
  await act(async () =>
    receiveWindowMessage({ type: "settings", patch: { screenRecordingPrivacy: false } }),
  );
  expect(chip().textContent).toContain("zuqfile.jpg");
});
