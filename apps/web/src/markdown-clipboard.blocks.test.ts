// @vitest-environment jsdom
import { expect, it } from "vite-plus/test";

import {
  chatMarkdownClipboardPayload,
  serializeRenderedMarkdownFragment,
} from "./markdown-clipboard";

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
