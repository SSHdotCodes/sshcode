// @vitest-environment jsdom
import { expect, it } from "vite-plus/test";

import {
  chatMarkdownClipboardPayload,
  serializeRenderedMarkdownFragment,
  serializeTableElementToCsv,
  serializeTableElementToHtml,
} from "./markdown-clipboard";

it.each([0, 3])("keeps a rowspan of %i from shifting the next group on rich paste", (span) => {
  const table = document.createElement("table");
  table.innerHTML =
    "<thead><tr><th>Team</th><th>Count</th></tr></thead>" +
    `<tbody><tr><td rowspan="${span}">North</td><td>1</td></tr><tr><td>2</td></tr></tbody>` +
    "<tbody><tr><td>South</td><td>3</td></tr></tbody>";
  const html = serializeTableElementToHtml(table);
  const pasted = new DOMParser().parseFromString(html, "text/html").querySelector("table")!;
  expect(serializeTableElementToCsv(pasted)).toBe("Team,Count\nNorth,1\n,2\nSouth,3");
});

it.each([
  [0, 0, "| Sample | Mass | Count |\n| --- | --- | --- |", [["Sample", "Mass", "Count"]]],
  [1, 1, "| 2 mg | 10 |\n| --- | --- |", [["2 mg", "10"]]],
  [
    1,
    3,
    "|  | 2 mg | 10 |\n| --- | --- | --- |\n| B | 3 mg | 20 |\n| C | 4 mg |  |",
    [
      ["", "2 mg", "10"],
      ["B", "3 mg", "20"],
      ["C", "4 mg", ""],
    ],
  ],
] as const)(
  "keeps the columns when dragging between cells in rows %i to %i",
  (start, end, markdown, grid) => {
    const table = document.createElement("table");
    table.innerHTML =
      "<thead><tr><th>Sample</th><th>Mass</th><th>Count</th></tr></thead>" +
      "<tbody><tr><td>A</td><td>2 mg</td><td>10</td></tr></tbody>" +
      "<tbody><tr><td>B</td><td>3 mg</td><td>20</td></tr><tr><td>C</td><td>4 mg</td><td>30</td></tr></tbody>";
    document.body.append(table);
    try {
      const selection = document.getSelection()!;
      const from = table.rows[start]!.cells[start === 0 ? 0 : 1]!.firstChild!;
      const to = table.rows[end]!.cells[start === end ? 2 : 1]!.firstChild!;
      selection.setBaseAndExtent(from, 0, to, to.textContent!.length);
      const { text, html } = chatMarkdownClipboardPayload(selection)!;
      expect(text).toBe(markdown);
      const pasted = new DOMParser().parseFromString(html, "text/html").querySelector("table")!;
      expect([...pasted.rows].map((row) => [...row.cells].map((cell) => cell.textContent))).toEqual(
        grid,
      );
    } finally {
      table.remove();
    }
  },
);

it.each([
  ["<ul><li>Parent<ul><li>Child</li></ul></li></ul>", "- Parent\n  - Child"],
  ["<ul><li>Intro<p>Details</p></li></ul>", "- Intro\n\n  Details"],
  ["<ul><li>Note<blockquote>Quoted</blockquote></li></ul>", "- Note\n  > Quoted"],
  ["<ul><li>Intro<h3>Title</h3></li></ul>", "- Intro\n  ### Title"],
  ["<blockquote>Lead<ul><li>Item</li></ul></blockquote>", "> Lead\n>\n> - Item"],
  ["<blockquote>Lead<p>Details</p></blockquote>", "> Lead\n>\n> Details"],
  ["<blockquote>Lead<h3>Title</h3></blockquote>", "> Lead\n>\n> ### Title"],
  ["<p>Keep <em>inline</em> text</p>", "Keep *inline* text"],
  ["<li>Lead<span aria-hidden='true'>ignore</span> text</li>", "Lead text"],
])("copies compact HTML without merging Markdown blocks (%s)", (html, expected) => {
  const container = document.createElement("div");
  container.innerHTML = html;
  expect(serializeRenderedMarkdownFragment(container)).toBe(expected);
});

it("names a picture this window downloaded, which nothing else can load", () => {
  // Bug covered: a picture of a chat on another computer pasted into a mail as a broken image.
  const container = document.createElement("div");
  container.innerHTML =
    "<p>Before <img src='blob:http://app/1' alt='Home' data-markdown-copy='![Home](shots/home (1).png \"Start\")'> after</p>" +
    "<img src='blob:http://app/2' alt='Unnamed'>" +
    "<img src='https://example.com/a.png' alt='Web' data-markdown-copy='![Web](https://example.com/a.png)'>";
  document.body.replaceChildren(container);
  const selection = document.getSelection()!;
  selection.selectAllChildren(container);
  const { html, text } = chatMarkdownClipboardPayload(selection)!;
  expect(text).toContain('![Home](shots/home (1).png "Start")');
  expect(html).not.toContain("blob:");
  expect(html).toContain("Before <code>shots/home (1).png</code> after");
  expect(html).toContain("<code>Unnamed</code>");
  expect(html).toContain('src="https://example.com/a.png"');
  document.body.replaceChildren();
});
