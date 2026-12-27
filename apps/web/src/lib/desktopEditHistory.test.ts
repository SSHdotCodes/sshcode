// @vitest-environment jsdom

import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { installDesktopEditHistory } from "./desktopEditHistory";

let menuAction: ((action: string) => void) | undefined;
let uninstall: (() => void) | undefined;
const execCommand = vi.fn((_command: string) => true);

beforeEach(() => {
  // jsdom knows none of these.
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  Object.defineProperty(HTMLElement.prototype, "isContentEditable", {
    configurable: true,
    get(this: HTMLElement) {
      return this.closest("[contenteditable=true]") !== null;
    },
  });
  document.execCommand = execCommand;
  execCommand.mockClear();
  uninstall = installDesktopEditHistory({
    onMenuAction: (listener) => {
      menuAction = listener;
      return () => {
        menuAction = undefined;
      };
    },
  });
});

afterEach(() => {
  uninstall?.();
  document.body.replaceChildren();
  Reflect.deleteProperty(HTMLElement.prototype, "isContentEditable");
});

it("undoes and redoes what the focused editor keeps in its own history", () => {
  const element = document.createElement("div");
  document.body.append(element);
  const editor = new Editor({ element, extensions: [StarterKit], content: "" });
  editor.view.dom.focus();
  // A paste the editor inserts itself, which Chromium's own history never sees.
  editor.commands.insertContent("a pasted picture");
  menuAction?.("undo");
  expect(editor.getText()).toBe("");
  menuAction?.("redo");
  expect(editor.getText()).toBe("a pasted picture");
  expect(execCommand).not.toHaveBeenCalled();
  editor.destroy();
});

it("leaves plain fields to the browser and other menu entries alone", () => {
  const field = document.createElement("input");
  document.body.append(field);
  field.focus();
  menuAction?.("open-settings");
  expect(execCommand).not.toHaveBeenCalled();
  menuAction?.("undo");
  menuAction?.("redo");
  expect(execCommand.mock.calls).toEqual([["undo"], ["redo"]]);
});
