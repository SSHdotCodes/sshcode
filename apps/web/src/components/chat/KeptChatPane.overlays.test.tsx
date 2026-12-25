// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { AlertDialog, AlertDialogPopup } from "../ui/alert-dialog";
import { Combobox, ComboboxPopup } from "../ui/combobox";
import { Dialog, DialogPopup } from "../ui/dialog";
import { Menu, MenuPopup } from "../ui/menu";
import { Popover, PopoverPopup } from "../ui/popover";
import { Select, SelectPopup } from "../ui/select";
import { Sheet, SheetPopup } from "../ui/sheet";
import { KeptChatPane } from "./KeptChatPane";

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

const content = <input aria-label="Overlay" />;
const overlays: ReadonlyArray<readonly [string, ReactNode]> = [
  [
    "side panel",
    <Sheet key="sheet" open>
      <SheetPopup aria-label="Overlay">{content}</SheetPopup>
    </Sheet>,
  ],
  [
    "menu",
    <Menu key="menu" open>
      <MenuPopup>{content}</MenuPopup>
    </Menu>,
  ],
  [
    "popover",
    <Popover key="popover" open>
      <PopoverPopup aria-label="Overlay">{content}</PopoverPopup>
    </Popover>,
  ],
  [
    "select",
    <Select key="select" open>
      <SelectPopup>{content}</SelectPopup>
    </Select>,
  ],
  [
    "combobox",
    <Combobox key="combobox" open items={[]}>
      <ComboboxPopup aria-label="Options">{content}</ComboboxPopup>
    </Combobox>,
  ],
  [
    "dialog",
    <Dialog key="dialog" open>
      <DialogPopup aria-label="Overlay">{content}</DialogPopup>
    </Dialog>,
  ],
  [
    "question",
    <AlertDialog key="alert" open>
      <AlertDialogPopup aria-label="Overlay">{content}</AlertDialogPopup>
    </AlertDialog>,
  ],
];

it.each(overlays)("takes a kept chat's open %s off the next chat, and back", async (_, overlay) => {
  const show = (hidden: boolean) =>
    act(async () => root.render(<KeptChatPane hidden={hidden}>{overlay}</KeptChatPane>));
  const input = () => document.querySelector<HTMLInputElement>('input[aria-label="Overlay"]');

  await show(false);
  const typed = input()!;
  typed.value = "half a sentence";
  expect(container.contains(typed)).toBe(false);
  expect(typed.closest("[hidden]")).toBeNull();

  await show(true);
  expect(input()?.closest("[hidden]")).not.toBeNull();

  await show(false);
  expect(input()).toBe(typed);
  expect(typed.closest("[hidden]")).toBeNull();
});
