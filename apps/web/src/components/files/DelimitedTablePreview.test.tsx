// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { DelimitedTablePreview } from "./DelimitedTablePreview";

let root: Root;
let container: HTMLDivElement;
const show = (rows: number, name = "result.csv") =>
  act(async () =>
    root.render(
      <DelimitedTablePreview
        key={name}
        name={name}
        text={`id\n${Array.from({ length: rows }, (_, row) => `row ${row + 1}`).join("\n")}`}
        delimiter=","
        placeKey={name}
      />,
    ),
  );
const cells = () => [...container.querySelectorAll("td")].map((cell) => cell.textContent);
const scroll = () =>
  act(async () => {
    container
      .querySelector("table")!
      .parentElement!.dispatchEvent(new Event("scroll", { bubbles: true }));
  });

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

it("goes on to the last row while somebody scrolls down, and is still there after another tab", async () => {
  await show(350);
  expect(cells().length).toBeLessThan(350);
  expect(container.textContent).not.toContain("Switch to source");
  for (let times = 0; times < 5; times += 1) await scroll();
  expect(cells()).toEqual(Array.from({ length: 350 }, (_, row) => `row ${row + 1}`));

  await show(3, "other.csv");
  expect(cells()).toHaveLength(3);
  await show(350);
  expect(cells()).toHaveLength(350);
});
