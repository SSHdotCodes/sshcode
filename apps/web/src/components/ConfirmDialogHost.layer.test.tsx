// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { requestConfirmDialog, resetConfirmDialogForTests } from "../confirmDialog";
import { ConfirmDialogHost } from "./ConfirmDialogHost";
import { Dialog, DialogPopup, DialogTitle } from "./ui/dialog";

// jsdom applies no stylesheet, so the stacking order is read off the z utilities.
const layer = (selector: string) => {
  const classes = document.querySelector(selector)!.className;
  return Math.max(...[...classes.matchAll(/(?:^|\s)z-\[?(\d+)/g)].map((match) => Number(match[1])));
};

it("draws a question asked over a picture above the picture", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <>
        <Dialog open>
          <DialogPopup variant="media">
            <DialogTitle>Picture</DialogTitle>
          </DialogPopup>
        </Dialog>
        <ConfirmDialogHost />
      </>,
    ),
  );
  await act(async () => {
    void requestConfirmDialog("Discard your drawing?");
  });

  expect(layer("[data-slot=alert-dialog-viewport]")).toBeGreaterThan(
    layer("[data-slot=dialog-viewport]"),
  );
  await act(async () => root.unmount());
  resetConfirmDialogForTests();
  container.remove();
  vi.unstubAllGlobals();
});

it("returns to the open chat when Delete removes the dialog's row before close", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const list = document.createElement("div");
  list.dataset.sidebar = "content";
  const current = document.createElement("button");
  current.dataset.sidebarThreadRow = "";
  current.setAttribute("aria-current", "page");
  const other = document.createElement("button");
  other.dataset.sidebarThreadRow = "";
  list.append(current, other);
  document.body.append(container, list);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<ConfirmDialogHost />));
    other.focus();
    await act(async () => {
      void requestConfirmDialog("Delete chat?");
    });
    const confirm = [...document.querySelectorAll("button")].find(
      (button) => button.textContent === "Delete",
    )!;
    confirm.focus();
    await act(async () => {
      confirm.click();
      other.remove();
    });
    expect(document.activeElement).toBe(current);
  } finally {
    await act(async () => root.unmount());
    resetConfirmDialogForTests();
    list.remove();
    container.remove();
    vi.unstubAllGlobals();
  }
});
