import { describe, expect, it } from "vite-plus/test";

import { isNotebookFile, parseNotebook, settledTerminalText } from "./notebookPreview.ts";

const ESC = String.fromCharCode(27);
const code = (source: string | string[], outputs: unknown[] = [], execution_count = 1) => ({
  cell_type: "code",
  execution_count,
  metadata: {},
  source,
  outputs,
});
const notebook = (cells: unknown[], metadata: unknown = {}) =>
  JSON.stringify({ cells, metadata, nbformat: 4, nbformat_minor: 5 });
const outputsOf = (...outputs: unknown[]) =>
  parseNotebook(notebook([code("x", outputs)]))!.cells[0]!.outputs;

describe("notebook preview", () => {
  it("knows notebooks by their name", () => {
    expect(isNotebookFile("runs/Train.IPYNB")).toBe(true);
    expect(isNotebookFile("ipynb.json")).toBe(false);
  });

  it("reads text saved as one string or as lines, and leaves out empty cells", () => {
    const result = parseNotebook(
      notebook(
        [
          { cell_type: "markdown", metadata: {}, source: ["# Title\n", "Words"] },
          code(["a = 1\n", "a"], [], 3),
          code(""),
          { cell_type: "raw", metadata: {}, source: "as it is" },
        ],
        { language_info: { name: "Julia" } },
      ),
    )!;
    expect(result.complete).toBe(true);
    expect(result.cells).toEqual([
      { kind: "markdown", source: "# Title\nWords", language: "", count: null, outputs: [] },
      { kind: "code", source: "a = 1\na", language: "julia", count: 3, outputs: [] },
      { kind: "raw", source: "as it is", language: "", count: null, outputs: [] },
    ]);
  });

  it("colors a cell by its magic, else by the notebook's language", () => {
    const sources = ["%%bash\nls", "%%time\nrun()", "%%constructor\nx"];
    const cells = parseNotebook(notebook(sources.map((source) => code(source))))!.cells;
    expect(cells.map((cell) => cell.language)).toEqual(["bash", "python", "python"]);
  });

  it("shows a progress bar's last state, across the pieces it was saved in", () => {
    expect(
      outputsOf(
        { output_type: "stream", name: "stderr", text: "\r 10%|#   |" },
        { output_type: "stream", name: "stderr", text: ["\r100%|####|", "\n"] },
        { output_type: "stream", name: "stdout", text: "done\n" },
      ),
    ).toEqual([{ kind: "text", text: "100%|####|\ndone\n" }]);
    expect(settledTerminalText(`${ESC}[1;31mred${ESC}[0m\r\nnext`)).toBe("red\nnext");
    expect(settledTerminalText(`${ESC}]8;;https://example.com${ESC}\\link${ESC}]8;;${ESC}\\`)).toBe(
      "link",
    );
  });

  it("keeps an error with its traceback, without color codes", () => {
    expect(
      outputsOf(
        {
          output_type: "error",
          ename: "ValueError",
          evalue: "no",
          traceback: ["-".repeat(75), `${ESC}[31mValueError${ESC}[0m`, "line 2"],
        },
        { output_type: "error", ename: "KeyError", evalue: "'a'", traceback: [] },
      ),
    ).toEqual([
      { kind: "error", text: "ValueError\nline 2" },
      { kind: "error", text: "KeyError: 'a'" },
    ]);
  });

  it("takes the richest form that needs nothing run", () => {
    const show = (data: Record<string, unknown>) =>
      outputsOf({ output_type: "display_data", data, metadata: {} })[0];
    expect(show({ "image/png": "aGVs\nbG8=\n", "text/plain": "<Figure size 1x1>" })).toEqual({
      kind: "image",
      src: "data:image/png;base64,aGVsbG8=",
    });
    expect(show({ "image/png": 'x" onerror="y', "text/plain": "a plot" })).toEqual({
      kind: "text",
      text: "a plot",
    });
    expect(show({ "image/svg+xml": ["<svg>", "</svg>"] })).toEqual({
      kind: "image",
      src: "data:image/svg+xml;charset=utf-8,%3Csvg%3E%3C%2Fsvg%3E",
    });
    expect(
      show({
        "text/html": "<b>hi</b>",
        "text/plain": "<IPython.core.display.HTML object>",
      }),
    ).toEqual({ kind: "html", html: "<b>hi</b>", text: "" });
    expect(show({ "text/latex": "$x^2$", "text/plain": "x**2" })).toEqual({
      kind: "markdown",
      text: "$x^2$",
    });
    expect(show({ "application/vnd.plotly.v1+json": { data: [] } })).toEqual({
      kind: "interactive",
    });
    expect(show({ "application/json": { a: 1 } })).toEqual({
      kind: "text",
      text: '{\n  "a": 1\n}',
    });
  });

  it("shows the whole cells of a file that is cut", () => {
    const cells = [code('print("}]\\"")'), code("two"), code("three")];
    const text = notebook(cells);
    for (let end = 0; end < text.length; end++) {
      const result = parseNotebook(text.slice(0, end));
      if (result === null) expect(end).toBeLessThanOrEqual(text.indexOf("["));
      else {
        expect(result.complete).toBe(false);
        expect(['print("}]\\"")', "two", "three"].slice(0, result.cells.length)).toEqual(
          result.cells.map((cell) => cell.source),
        );
      }
    }
    const cut = parseNotebook(text.slice(0, text.indexOf("three")))!;
    expect(cut.cells).toHaveLength(2);
    // Another tool may write the metadata first.
    const later = `{"metadata":{"cells":[1,{"a":[]}]},"cells":[${JSON.stringify(cells[1])},{"cell`;
    expect(parseNotebook(later)!.cells.map((cell) => cell.source)).toEqual(["two"]);
  });

  it("says when something is not a notebook", () => {
    for (const text of ["", "hello", "[]", "{}", '{"cells":{}}', "null", '{"worksheets":[]}'])
      expect(parseNotebook(text)).toBeNull();
    expect(parseNotebook('{"cells":[null,1,"a",{}]}')).toEqual({ cells: [], complete: true });
  });
});
