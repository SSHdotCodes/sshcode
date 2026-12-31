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

it("keeps the columns on both sides of prose copied between two tables", () => {
  const host = document.createElement("div");
  const table =
    "<table><thead><tr><th>Name</th><th>Time</th><th>Size</th></tr></thead>" +
    "<tbody><tr><td>red</td><td>10</td><td>2</td></tr>" +
    "<tr><td>blue</td><td>25</td><td>5</td></tr></tbody></table>";
  host.innerHTML = table + "<p>After</p>" + table;
  document.body.append(host);
  try {
    const [before, after] = host.querySelectorAll("table");
    const selection = document.getSelection()!;
    selection.setBaseAndExtent(
      before!.rows[1]!.cells[1]!.firstChild!,
      0,
      after!.rows[1]!.cells[1]!.firstChild!,
      2,
    );
    const { text, html } = chatMarkdownClipboardPayload(selection)!;
    expect(text).toBe(
      "|  | 10 | 2 |\n| --- | --- | --- |\n| blue | 25 | 5 |\n\n" +
        "After\n\n| Name | Time | Size |\n| --- | --- | --- |\n| red | 10 |  |",
    );
    const pasted = new DOMParser().parseFromString(html, "text/html");
    expect([...pasted.querySelectorAll("table")].map(serializeTableElementToCsv)).toEqual([
      ",10,2\nblue,25,5",
      "Name,Time,Size\nred,10,",
    ]);
  } finally {
    host.remove();
  }
});

it.each([
  [
    '<ol start="6"><li>skip</li><li value="11">middle</li><li>first</li><li>second</li></ol>',
    "12. first\n13. second",
    '<ol start="12">',
  ],
  [
    '<ul><li><input type="checkbox" checked> first</li><li><input type="checkbox"> second</li></ul>',
    "- [x] first\n- [ ] second",
    "☑ first",
  ],
  ["<blockquote><p>first</p><p>second</p></blockquote>", "> first\n>\n> second", "<blockquote>"],
])("keeps the structure when copying across siblings inside %s", (source, markdown, rich) => {
  const host = document.createElement("div");
  host.innerHTML = source;
  document.body.append(host);
  try {
    const selection = document.getSelection()!;
    const last = host.firstElementChild!.lastElementChild!;
    const first = last.previousElementSibling!.lastChild!;
    selection.setBaseAndExtent(last.lastChild!, last.lastChild!.textContent!.length, first, 0);
    const { text, html } = chatMarkdownClipboardPayload(selection)!;
    expect(text).toBe(markdown);
    expect(html).toContain(rich);
  } finally {
    host.remove();
  }
});

it("keeps newlines, indentation and highlighting when pasting part of a code block", () => {
  const host = document.createElement("div");
  host.innerHTML =
    '<pre><code>skip\n<span style="color:red">if done:</span>\n    return 1\nmore</code></pre>';
  document.body.append(host);
  try {
    const selection = document.getSelection()!;
    const code = host.querySelector("code")!;
    selection.setBaseAndExtent(code.firstChild!, 4, code.lastChild!, 13);
    const { text, html } = chatMarkdownClipboardPayload(selection)!;
    const pasted = new DOMParser().parseFromString(html, "text/html");
    expect(text).toBe("\nif done:\n    return 1");
    expect(pasted.querySelector("pre")?.textContent).toBe(text);
    expect(pasted.querySelector("span")?.style.color).toBe("red");
  } finally {
    host.remove();
  }
});

it("keeps an expanded section's title and body on rich paste without the toggle", () => {
  const host = document.createElement("div");
  host.innerHTML =
    '<div data-markdown-details data-markdown-details-open="true">' +
    "<button data-markdown-details-summary><svg></svg><span>Why this helps</span></button>" +
    "<div><div data-markdown-details-content><p>Read <b>both</b> files.</p></div></div></div>";
  document.body.append(host);
  try {
    const selection = window.getSelection()!;
    selection.selectAllChildren(host);
    const { html } = chatMarkdownClipboardPayload(selection)!;
    const pasted = new DOMParser().parseFromString(html, "text/html");
    expect(pasted.body.textContent).toBe("Why this helpsRead both files.");
    expect(pasted.querySelector("button, svg")).toBeNull();
    expect(pasted.querySelector("b")?.textContent).toBe("both");
  } finally {
    host.remove();
  }
});

it("leaves an unselected section heading out of a drag into the next paragraph", () => {
  const host = document.createElement("div");
  host.innerHTML =
    '<div data-markdown-details data-markdown-details-open="true">' +
    "<button data-markdown-details-summary>Explanation</button>" +
    "<div><div data-markdown-details-content><p>First paragraph.</p></div></div></div>" +
    "<p>Second paragraph.</p>";
  document.body.append(host);
  try {
    const selection = window.getSelection()!;
    selection.setBaseAndExtent(host.querySelector("p")!.firstChild!, 6, host.lastElementChild!, 1);
    expect(chatMarkdownClipboardPayload(selection)?.text).toBe("paragraph.\n\nSecond paragraph.");
  } finally {
    host.remove();
  }
});

it("preserves repeated spaces in inline code, including when pasted into a spreadsheet", () => {
  const table = document.createElement("table");
  table.innerHTML = "<tbody><tr><td>one   two</td><td><code>one   two</code></td></tr></tbody>";
  expect(serializeTableElementToCsv(table)).toBe("one two,one   two");
  const pasted = new DOMParser().parseFromString(serializeTableElementToHtml(table), "text/html");
  expect(pasted.querySelector("td:last-child")!.textContent?.replaceAll("\u00a0", " ")).toBe(
    "one   two",
  );
});

it("pastes spaces in code as ordinary spaces alongside nonbreaking prose", () => {
  const table = document.createElement("table");
  table.innerHTML = "<tbody><tr><td>Unit&nbsp;1: <code>a  b</code></td></tr></tbody>";
  const pasted = new DOMParser().parseFromString(serializeTableElementToHtml(table), "text/html");
  expect(pasted.querySelector("td")!.textContent).toBe("Unit\u00a01: a  b");
});

it("starts with the selected subtask and keeps the next parent's own number", () => {
  const host = document.createElement("div");
  host.innerHTML =
    '<ol start="4"><li><input type="checkbox"> parent<ul><li><input type="checkbox" checked> child</li></ul></li><li>next</li></ol>';
  document.body.append(host);
  try {
    const selection = document.getSelection()!;
    const child = host.querySelector("ul li")!.lastChild!;
    const next = host.querySelector("ol > li:last-child")!.lastChild!;
    selection.setBaseAndExtent(next, 4, child, 1);
    const { text, html } = chatMarkdownClipboardPayload(selection)!;
    expect(text).toBe("- [x] child\n\n5. next");
    expect(html).not.toContain("☐");
    expect(html).toContain("☑");
    expect(html).toContain('start="5"');
  } finally {
    host.remove();
  }
});

it("stops before an unselected heading even when its first word is bold", () => {
  const host = document.createElement("div");
  host.innerHTML = '<ol start="4"><li>first</li></ol><h3><strong>Next</strong></h3>';
  document.body.append(host);
  try {
    const selection = document.getSelection()!;
    selection.setBaseAndExtent(
      host.querySelector("li")!.firstChild!,
      0,
      host.querySelector("strong")!.firstChild!,
      0,
    );
    const { text, html } = chatMarkdownClipboardPayload(selection)!;
    expect(text).toBe("4. first");
    expect(html).not.toContain("<h3>");
  } finally {
    host.remove();
  }
});

it("copies no heading marker when only the break before a code block was selected", () => {
  const host = document.createElement("div");
  host.innerHTML = "<h2>Title</h2>\n<pre><code>example</code></pre>";
  document.body.append(host);
  try {
    const selection = document.getSelection()!;
    selection.setBaseAndExtent(
      host.querySelector("h2")!.firstChild!,
      5,
      host.querySelector("code")!.firstChild!,
      0,
    );
    expect(chatMarkdownClipboardPayload(selection)).toBeNull();
  } finally {
    host.remove();
  }
});

it("keeps just the parent's number and checkbox up to the first nested item", () => {
  const host = document.createElement("div");
  host.innerHTML =
    '<ol start="5"><li>before</li><li>\n<p><input type="checkbox"> parent</p>\n<ul>\n<li>child one</li>\n</ul>\n</li></ol>';
  document.body.append(host);
  try {
    const selection = document.getSelection()!;
    selection.setBaseAndExtent(host.querySelector("p")!, 0, host.querySelector("ul li")!, 0);
    const payload = chatMarkdownClipboardPayload(selection)!;
    expect(payload.text).toBe("6. [ ] parent");
    expect(payload.html).toContain('start="6"');
    expect(payload.html).not.toContain("<ul>");
  } finally {
    host.remove();
  }
});

it("does not take a parent's checkbox when starting at the end of its first child", () => {
  const host = document.createElement("div");
  host.innerHTML =
    '<ul><li><input type="checkbox"> parent<ul><li>one</li><li>two</li></ul></li><li><input type="checkbox" checked> done</li></ul>';
  document.body.append(host);
  try {
    const selection = document.getSelection()!;
    selection.setBaseAndExtent(
      host.querySelector("ul ul li")!.firstChild!,
      3,
      host.querySelector("input[checked]")!.nextSibling!,
      5,
    );
    const payload = chatMarkdownClipboardPayload(selection)!;
    expect(payload.text).toBe("- two\n\n- [x] done");
    expect(payload.html).not.toContain("☐");
  } finally {
    host.remove();
  }
});

it("leaves out the next item when it starts with a file's icon", () => {
  const host = document.createElement("div");
  host.innerHTML =
    '<ul><li>first item</li><li><span data-markdown-copy="src/a.ts:3"><button data-markdown-file-link><svg></svg><span data-slot="context-chip-label">a.ts</span></button></span></li></ul>';
  document.body.append(host);
  try {
    const selection = document.getSelection()!;
    selection.setBaseAndExtent(
      host.querySelector("li")!.firstChild!,
      0,
      host.querySelector('[data-slot="context-chip-label"]')!.firstChild!,
      0,
    );
    expect(chatMarkdownClipboardPayload(selection)?.text).toBe("- first item");
  } finally {
    host.remove();
  }
});

it("includes the next marker only when the drag reaches the file name", () => {
  const host = document.createElement("div");
  host.innerHTML =
    '<ol start="4"><li>first</li><li>\n<p><button data-markdown-file-link data-markdown-copy="src/a.ts:3"><svg></svg><span data-slot="context-chip-label">a.ts</span></button></p>\n</li></ol>';
  document.body.append(host);
  try {
    const selection = document.getSelection()!;
    const start = host.querySelector("li")!.firstChild!;
    const file = host.querySelector('[data-slot="context-chip-label"]')!.firstChild!;
    selection.setBaseAndExtent(file, 0, start, 0);
    const before = chatMarkdownClipboardPayload(selection)!;
    expect(before.text).toBe("4. first");
    expect(before.html.match(/<li>/g)).toHaveLength(1);
    selection.setBaseAndExtent(start, 0, file, 1);
    expect(chatMarkdownClipboardPayload(selection)?.text).toBe("4. first\n5. src/a.ts:3");
  } finally {
    host.remove();
  }
});
