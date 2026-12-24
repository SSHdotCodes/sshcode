// @vitest-environment jsdom

import { RunId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { ChangedFilesTree, evenRowWindow } from "./ChangedFilesTree";

let root: Root;
let scroller: HTMLDivElement;
let listTop = 0;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  listTop = 0;
  scroller = document.createElement("div");
  scroller.style.overflowY = "auto";
  document.body.append(scroller);
  root = createRoot(scroller);
  // jsdom lays nothing out: 28 px rows in an 800 px view, the list `listTop` below its top edge.
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(28);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(800);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return new DOMRect(0, this === scroller ? 0 : listTop, 600, 800);
  });
});

afterEach(async () => {
  await act(() => root.unmount());
  scroller.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const show = (files: number, allDirectoriesExpanded = true) =>
  act(() =>
    root.render(
      <ChangedFilesTree
        runId={RunId.make("turn-1")}
        files={Array.from({ length: files }, (_, index) => ({
          path: `src/dir${Math.floor(index / 100)}/file${index}.ts`,
          kind: "modified",
          additions: 1,
          deletions: 0,
        }))}
        allDirectoriesExpanded={allDirectoriesExpanded}
        resolvedTheme="light"
        onOpenTurnDiff={() => {}}
      />,
    ),
  );
const buttons = () => scroller.querySelectorAll("button").length;
/** The drawn rows and the empty room above and below them, in rows. */
const totalRows = () =>
  [...scroller.querySelectorAll<HTMLElement>("[aria-hidden][style*='height']")].reduce(
    (sum, spacer) => sum + Number.parseFloat(spacer.style.height) / 28,
    buttons(),
  );

describe("a turn that touched a whole repository", () => {
  it("draws the rows near the view and keeps the room of the others", async () => {
    await show(20_000);
    // 20,000 files, 200 folders and the `src` above them.
    expect(totalRows()).toBe(20_201);
    expect(buttons()).toBeLessThan(150);
    expect(scroller.textContent).toContain("file0.ts");

    // 300,000 px down: row 10,714, which is file 10,606 behind 107 folders and `src`.
    listTop = -300_000;
    await act(() => scroller.dispatchEvent(new Event("scroll")));
    expect(scroller.textContent).toContain("file10606.ts");
    expect(scroller.textContent).not.toContain("file0.ts");
    expect(totalRows()).toBe(20_201);

    // Scrolled past its end, the last rows are ready.
    listTop = -2_000_000;
    await act(() => scroller.dispatchEvent(new Event("scroll")));
    expect(scroller.textContent).toContain("file19999.ts");
  });

  it("draws every row of an ordinary turn", async () => {
    await show(100);
    expect(buttons()).toBe(101);
    expect(totalRows()).toBe(101);
  });

  it("opens one folder without the others", async () => {
    await show(20_000, false);
    expect(buttons()).toBe(1);
    await act(() => scroller.querySelector("button")!.click());
    expect(totalRows()).toBe(201);
    const folder = [...scroller.querySelectorAll("button")].find((row) =>
      row.textContent?.startsWith("dir0"),
    );
    await act(() => folder!.click());
    expect(totalRows()).toBe(301);
  });
});

it("evenRowWindow never leaves the list's own rows", () => {
  const input = { count: 1_000, rowHeight: 28, height: 800 };
  expect(evenRowWindow({ ...input, top: -5_000 })).toMatchObject({ first: 0, before: 0 });
  expect(evenRowWindow({ ...input, top: 1e9 })).toMatchObject({ last: 1_000, after: 0 });
  const { first, last, before, after } = evenRowWindow({ ...input, top: 14_000 });
  expect(first).toBeLessThan(500);
  expect(last).toBeGreaterThan(529);
  expect(before + (last - first) * 28 + after).toBe(28_000);
});
