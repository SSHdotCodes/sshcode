// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it } from "vite-plus/test";

import { installPendingControlFocus } from "./pendingControlFocus";

let uninstall: () => void;
let save: HTMLButtonElement;
let next: HTMLButtonElement;

beforeEach(() => {
  uninstall = installPendingControlFocus();
  document.body.innerHTML = `<button>Save</button><button>Next</button>`;
  [save, next] = document.querySelectorAll("button") as unknown as [
    HTMLButtonElement,
    HTMLButtonElement,
  ];
});
afterEach(() => {
  uninstall();
  document.body.replaceChildren();
});

/** Turns it off as a browser does, which takes the focus along: jsdom blurs only while on. */
function turnOff(control: HTMLButtonElement | HTMLInputElement) {
  Object.defineProperty(control, "disabled", { configurable: true, value: true });
  control.blur();
  Reflect.deleteProperty(control, "disabled");
  control.disabled = true;
}
/** A mutation observer reports on the next microtask. */
const settle = () => Promise.resolve();

it("gives the focus back to a button that worked for a moment", async () => {
  save.focus();
  turnOff(save);
  await settle();
  expect(document.activeElement).toBe(document.body);
  save.disabled = false;
  await settle();
  expect(document.activeElement).toBe(save);
});

it("gives the focus back to a field that was checked", async () => {
  const token = document.body.appendChild(document.createElement("input"));
  token.focus();
  turnOff(token);
  await settle();
  token.disabled = false;
  await settle();
  expect(document.activeElement).toBe(token);
});

it("leaves the focus where the person took it meanwhile", async () => {
  save.focus();
  turnOff(save);
  next.focus();
  save.disabled = false;
  await settle();
  expect(document.activeElement).toBe(next);

  save.focus();
  turnOff(save);
  document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  save.disabled = false;
  await settle();
  expect(document.activeElement).toBe(document.body);
});

it("does not pull the focus to a button the person had left", async () => {
  save.focus();
  save.blur();
  save.disabled = true;
  await settle();
  save.disabled = false;
  await settle();
  expect(document.activeElement).toBe(document.body);
});
