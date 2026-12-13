// @vitest-environment jsdom
import { expect, it } from "vite-plus/test";

import { serializeRenderedMarkdownFragment } from "./markdown-clipboard";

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
