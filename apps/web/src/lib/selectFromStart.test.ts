// @vitest-environment jsdom
import { expect, it } from "vite-plus/test";

import { selectFromStart } from "./selectFromStart";

it("selects a long name and shows its start", () => {
  const field = document.createElement("input");
  field.value = "Export of 40,000 orders freezes the page";
  // Chrome scrolls to the end of what it selects; jsdom has no layout to scroll.
  const select = field.select.bind(field);
  field.select = () => {
    select();
    field.scrollLeft = 443;
  };
  selectFromStart(field);
  expect([field.selectionStart, field.selectionEnd]).toEqual([0, field.value.length]);
  expect(field.scrollLeft).toBe(0);
});
