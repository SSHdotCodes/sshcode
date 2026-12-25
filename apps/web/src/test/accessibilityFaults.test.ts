// @vitest-environment jsdom

import { afterEach, expect, it } from "vite-plus/test";

import { accessibilityFaults } from "./accessibilityFaults";

afterEach(() => {
  document.body.innerHTML = "";
});

function faultsIn(html: string): string[] {
  document.body.innerHTML = html;
  return accessibilityFaults(document.body);
}

it.each([
  [
    "a button with only an icon",
    `<button class="x"><svg aria-hidden="true"></svg></button>`,
    "button has no name",
  ],
  ["a field with nothing around it", `<input class="x">`, "textbox has no name"],
  [
    "a dialog without a title",
    `<div class="x" role="dialog"><h2>Move chat</h2></div>`,
    "dialog has no name",
  ],
  ["a name nothing says", `<span class="x" aria-label="Pinned"></span>`, "Without a role"],
  [
    "a button in a button",
    `<div class="x" role="button">Open <button>Close</button></div>`,
    "control inside a control",
  ],
  ["a search box", `<input class="x" role="combobox" aria-label="Search">`, "aria-expanded"],
])("reports %s", (_, html, fault) => {
  expect(faultsIn(html)).toEqual([expect.stringContaining(fault)]);
});

it.each([
  [
    "words, a picture's text or a label",
    `<button class="x">Send</button><a class="x" href="/"><img alt="Home"></a><button class="x"><svg aria-label="Close"></svg></button>`,
  ],
  [
    "the label around or beside a field",
    `<label>Name <input class="x"></label><label for="f">Mail</label><input class="x" id="f">`,
  ],
  [
    "a title it points at",
    `<div class="x" role="dialog" aria-labelledby="t"><h2 id="t">Move chat</h2></div>`,
  ],
  [
    "the button that opened it",
    `<button aria-label="Pick a color" id="b"></button><div class="x" role="dialog" aria-labelledby="b"></div>`,
  ],
  [
    "nothing, being hidden",
    `<div aria-hidden="true"><button class="x"></button></div><input class="x" type="hidden">`,
  ],
  ["nothing, being a test's stand-in", `<button></button><textarea></textarea>`],
])("accepts a name from %s", (_, html) => {
  expect(faultsIn(html)).toEqual([]);
});
