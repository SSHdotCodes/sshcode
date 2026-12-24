// @vitest-environment jsdom
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import type { Editor } from "@tiptap/core";
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { isShortcutTaken, resolveWindowShortcutCommand } from "../keybindings";
import { isEditableFocused } from "../lib/editableFocus";
import { ComposerPromptEditor, type ComposerPromptEditorHandle } from "./ComposerPromptEditor";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function mountEditor(): Promise<Editor> {
  await act(async () =>
    root.render(
      <ComposerPromptEditor
        editorRef={createRef<ComposerPromptEditorHandle>()}
        value=""
        cursor={0}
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
  return container.querySelector<HTMLElement & { editor: Editor }>(".tiptap")!.editor;
}

/** The command the window listener runs for Ctrl+Z pressed in the message box. */
async function commandForUndoPress(editor: Editor) {
  let command: string | null = null;
  const listen = (event: KeyboardEvent) => {
    if (isShortcutTaken(event)) return;
    command = resolveWindowShortcutCommand(event, DEFAULT_RESOLVED_KEYBINDINGS, {
      platform: "Linux",
      readContext: () => ({ editableFocus: isEditableFocused(event.target) }),
    });
  };
  const press = new KeyboardEvent("keydown", {
    key: "z",
    code: "KeyZ",
    keyCode: 90,
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
  });
  window.addEventListener("keydown", listen);
  await act(async () => void editor.view.dom.dispatchEvent(press));
  window.removeEventListener("keydown", listen);
  // The browser's own undo would change whichever field was edited last.
  expect(press.defaultPrevented).toBe(true);
  return command;
}

it("leaves Ctrl+Z to the chat actions while the message box has nothing to undo", async () => {
  const editor = await mountEditor();
  expect(await commandForUndoPress(editor)).toBe("thread.undo");
});

it("undoes typing before any chat action", async () => {
  const editor = await mountEditor();
  await act(async () => void editor.commands.insertContent("typed"));
  expect(await commandForUndoPress(editor)).toBeNull();
  expect(editor.getText()).toBe("");
  expect(await commandForUndoPress(editor)).toBe("thread.undo");
});
