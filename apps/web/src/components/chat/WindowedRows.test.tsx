// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { WindowedRows } from "./WindowedRows";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const rowKey = (row: string) => row;
const show = (count: number) =>
  act(() =>
    root.render(
      <WindowedRows
        label="Rows"
        rows={Array.from({ length: count }, (_, index) => `row-${index}`)}
        rowKey={rowKey}
        rowHeight={40}
      >
        {(row) => <li>{row}</li>}
      </WindowedRows>,
    ),
  );

it("keeps drawing the rows in view when a scrolled list grows long enough to window", async () => {
  await show(40);
  const list = container.querySelector("ul")!;
  list.scrollTop = 1_200;
  await act(() => list.dispatchEvent(new Event("scroll", { bubbles: true })));
  await show(41);
  expect(list.textContent).toContain("row-32");
});
