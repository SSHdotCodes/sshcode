// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("~/components/ChatMarkdown", () => ({
  default: (props: { text: string }) => <div data-markdown>{props.text}</div>,
}));

import { forgetKeptState } from "~/hooks/useKeptState";
import { NotebookPreview } from "./NotebookPreview";

const near = new Set<() => void>();
let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  near.clear();
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      private readonly tell: () => void;
      constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
        this.tell = () => callback([{ isIntersecting: true }]);
      }
      observe() {
        near.add(this.tell);
      }
      disconnect() {
        near.delete(this.tell);
      }
    },
  );
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  forgetKeptState(() => true);
  vi.unstubAllGlobals();
});

const code = (source: string, outputs: unknown[] = [], execution_count: number | null = 1) => ({
  cell_type: "code",
  execution_count,
  source,
  outputs,
});
const show = (text: string, placeKey = "place") =>
  act(async () =>
    root.render(
      <NotebookPreview
        name="run.ipynb"
        text={text}
        placeKey={placeKey}
        cwd={undefined}
        source={<p>the source</p>}
      />,
    ),
  );
const notebook = (cells: unknown[]) => JSON.stringify({ cells, metadata: {}, nbformat: 4 });
const html = (value: string, plain = "") => ({
  output_type: "execute_result",
  data: { "text/html": value, "text/plain": plain },
});

describe("NotebookPreview", () => {
  it("fences code that has fences of its own", async () => {
    await show(notebook([code('"""\n```js\n````\n"""')]));
    expect(host.querySelector("[data-markdown]")!.textContent).toBe(
      '`````python\n"""\n```js\n````\n"""\n`````',
    );
  });

  it("draws a table's words and none of its markup", async () => {
    await show(
      notebook([
        code("df", [
          html(
            '<div><style>p{}</style><script>alert(1)</script><table onclick="x()"><tr><th colspan="2">run</th></tr><tr><td><img src="https://example.com/a.png" onerror="x()">base</td><td>0.4</td></tr></table><p>1 rows × 2 columns</p></div>',
          ),
        ]),
      ]),
    );
    const table = host.querySelector("table")!;
    expect([...table.rows].map((row) => [...row.cells].map((cell) => cell.textContent))).toEqual([
      ["run"],
      ["base", "0.4"],
    ]);
    expect(table.rows[0]!.cells[0]!.colSpan).toBe(2);
    expect(host.textContent).toContain("1 rows × 2 columns");
    expect(host.textContent).not.toMatch(/alert|p\{\}/);
    expect(host.querySelector("img, script, style, [onclick]")).toBeNull();
  });

  it("shows an HTML output without a table as words", async () => {
    await show(
      notebook([
        code("a", [html("<h3>Done</h3><b>12</b> of<br>12")]),
        code("b", [html("<script>draw()</script>", "Figure()")]),
        code("c", [html("<script>draw()</script>", "<IPython.core.display.HTML object>")]),
      ]),
    );
    expect([...host.querySelectorAll("pre")].map((pre) => pre.textContent)).toEqual([
      "Done\n12 of\n12",
      "Figure()",
    ]);
    expect(host.textContent).toContain("This output only shows in Jupyter.");
  });

  it("folds a long output to its start and a long error to its end", async () => {
    const lines = Array.from({ length: 200 }, (_, index) => `line ${index + 1}`).join("\n");
    await show(
      notebook([
        code("a", [{ output_type: "stream", text: `${lines}\n` }]),
        code("b", [{ output_type: "error", traceback: lines.split("\n") }]),
      ]),
    );
    const [printed, failed] = [...host.querySelectorAll("pre")];
    expect(printed!.textContent).toMatch(/^line 1\n[^]*line 24$/);
    expect(failed!.textContent).toMatch(/^line 177\n[^]*line 200$/);
    const more = [...host.querySelectorAll("button")].filter(
      (button) => button.textContent === "Show all 200 lines",
    );
    expect(more).toHaveLength(2);
    await act(async () => more[0]!.click());
    expect(printed!.textContent).toBe(lines);
    expect(more[0]!.textContent).toBe("Show less");
  });

  it("draws more cells while its end is near, and keeps them for the way back", async () => {
    const text = notebook(Array.from({ length: 45 }, (_, index) => code(`x${index}`)));
    const cells = () => host.querySelectorAll("[data-markdown]").length;
    const reachEnd = () => act(async () => [...near].forEach((tell) => tell()));
    await show(text);
    expect(cells()).toBe(20);
    await reachEnd();
    expect(cells()).toBe(40);
    await act(async () => root.render(null));
    await show(text);
    expect(cells()).toBe(40);
    await reachEnd();
    expect(cells()).toBe(45);
    expect(near.size).toBe(0);
  });

  it("says when the file was cut, and shows the source of what is no notebook", async () => {
    await show(notebook([code("one"), code("two")]).slice(0, -90));
    expect(host.querySelectorAll("[data-markdown]")).toHaveLength(1);
    expect(host.textContent).toContain("The rest doesn't fit in this preview.");
    await show('{"a":1}');
    expect(host.textContent).toContain("Here is its source.");
    expect(host.textContent).toContain("the source");
    await show(notebook([]));
    expect(host.textContent).toBe("This notebook is empty.");
  });
});
