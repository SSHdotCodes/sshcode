import { describe, expect, it } from "vite-plus/test";
import { markdownHtmlContent, markdownWithHtml, parseMarkdownDocument } from "./markdownDocument";
import { markdownImageSources } from "./markdownImageSources";

describe("HTML in native Markdown", () => {
  it("leaves code inside an HTML details block literal", () => {
    const content =
      '<details>\n<summary>Example</summary>\n\n```html\n<img src="literal.png">\n```\n\nUse `<img>` here.\n</details>';
    const result = markdownHtmlContent(content);
    expect(result).toContain('```html\n<img src="literal.png">\n```');
    expect(result).toContain("Use `<img>` here.");
    expect(result).not.toContain("<details>");
  });
  it("preserves screenshot URLs and captions from GitHub HTML image embeds", () => {
    expect(
      markdownHtmlContent(
        '<img width="900" alt="Before > after [settings]" src="https://example.com/before.png?a=1&amp;b=2" />',
      ),
    ).toBe("![Before > after \\[settings\\]](<https://example.com/before.png?a=1\\&b=2>)");
    expect(
      markdownHtmlContent(
        "<a href='https://example.com'><img src='https://example.com/banner.svg' alt='Review' /></a>",
      ),
    ).toBe("![Review](<https://example.com/banner.svg>)");
  });

  it("decodes HTML attributes once and preserves entity-shaped query values through Markdown", () => {
    const markdown =
      '<img alt="&amp;lt;" src="https://example.com/shot.png?label=&amp;lt;&amp;sig=a%26b">';
    expect(markdownWithHtml(markdown)).toBe(
      "![\\&lt;](<https://example.com/shot.png?label=\\&lt;\\&sig=a%26b>)",
    );
    expect(markdownImageSources(markdown)).toEqual([
      "https://example.com/shot.png?label=&lt;&sig=a%26b",
    ]);
    const paragraph = parseMarkdownDocument(markdown).children[0];
    expect(paragraph?.type).toBe("paragraph");
    if (paragraph?.type === "paragraph")
      expect(paragraph.children[0]).toMatchObject({ type: "image", alt: "&lt;" });
  });

  it("ignores code delimiters in HTML attributes and comments when collecting screenshots", () => {
    const markdown =
      '<details data-example="`">\n<summary>Proof</summary>\n<img src="https://example.com/shot.png" alt="Screenshot">\n<!-- ` -->\n</details>';
    expect(markdownHtmlContent(markdown)).toContain(
      "![Screenshot](<https://example.com/shot.png>)",
    );
    expect(markdownImageSources(markdown)).toEqual(["https://example.com/shot.png"]);
    expect(markdownWithHtml(markdown)).not.toContain("<img");
  });

  it("removes bot metadata and details wrappers while keeping the content", () => {
    const markdown =
      "<!-- generated bot metadata -->\n<details>\n<summary>Walkthrough</summary>\n\n## Changes\n\nText\n\n</details>";
    const result = markdownWithHtml(markdown);
    expect(result).not.toContain("<!--");
    expect(result).not.toContain("<details>");
    expect(result).toContain("**Walkthrough**");
    expect(result).toContain("## Changes");
    expect(parseMarkdownDocument(markdown).children.some((node) => node.type === "html")).toBe(
      false,
    );
  });

  it("still converts HTML next to code that only looks like it hides the tag", () => {
    const cases = [
      // A tilde fence holding backticks closes before the tag.
      "~~~\n```\n~~~\n<br>\n```",
      // An unpaired double backtick is literal, so the tag is not in a code span.
      "`` <br> `x`",
      // The escaped backtick opens nothing.
      "\\` <br> `x`",
      // A longer closing fence ends the block before the tag.
      "```js\nconst a = 1;\n````\n<br>\n```",
    ];
    for (const markdown of cases) expect(markdownWithHtml(markdown)).not.toContain("<br>");
    expect(markdownWithHtml("```tsx\n<View />\n```\n\nUse `Array<string>` and <br> here.")).toBe(
      "```tsx\n<View />\n```\n\nUse `Array<string>` and   \n here.",
    );
  });

  it("keeps words in angle brackets that no other tag opens or closes", () => {
    const kept: ReadonlyArray<readonly [markdown: string, shown: string]> = [
      ["Set <PORT> first", "Set \\<PORT> first"],
      ["`run` returns Promise<string> here", "`run` returns Promise\\<string> here"],
      ["Add a <template> to it, then a <Table>.", "Add a \\<template> to it, then a \\<Table>."],
      ["if a<b and c>d", "if a\\<b and c>d"],
      ["the <script> tag stays", "the \\<script> tag stays"],
      ["<your-key>", "\\<your-key>"],
      ["close it with </View>", "close it with \\</View>"],
    ];
    for (const [markdown, shown] of kept) expect(markdownWithHtml(markdown)).toBe(shown);
    // Formatting, and a pair the agent opened and closed, still leave only their content.
    expect(markdownWithHtml("a <b>bold</b> <note>word</note><br>")).toBe("a bold word  \n");
    const paragraph = parseMarkdownDocument("Set <PORT> first").children[0];
    expect(paragraph).toMatchObject({ children: [{ type: "text", value: "Set <PORT> first" }] });
  });

  it.each([
    // The native parser takes these line starts for HTML, and would drop the rest of the message.
    [
      "Run\n<scripts/build.ts> first.\n\nThen this.",
      "Run\n\\<scripts/build.ts> first.\n\nThen this.",
    ],
    ["<style-guide.md is new\n\nmore", "\\<style-guide.md is new\n\nmore"],
    ["<b></b><!-- draft\n\nmore", "\\<!-- draft\n\nmore"],
    ['<div ">kept</div>', "\n\nkept\n\n"],
    ["<p><!-- draft\n\nkept", "\n\n\n\nkept"],
    ["<?php if ($a > 1) stop();", " 1) stop();"],
    // Tags that only name themselves, also at the start of a line, where they open a block.
    ["<script> and <style> are blocked", "\\<script> and \\<style> are blocked"],
    ["<title> is `<b>` too\n\n**more**", "\\<title> is `<b>` too\n\n**more**"],
    // The same inside HTML. A pair is a field of that HTML, and leaves its content.
    ["<p>The <textarea> field</p>", "\n\nThe \\<textarea> field\n\n"],
    ["<div>a <title>b</title> c</div>", "\n\na b c\n\n"],
    ['<img alt="No picture yet">', "No picture yet"],
  ])("loses no words the window shows: %j", (markdown, shown) => {
    expect(markdownWithHtml(markdown)).toBe(shown);
  });

  it.each([
    // A line break inside a cell would end the row, and one inside a heading the heading.
    [
      "| a | b |\n|---|---|\n| one<br>two | <p>three</p> |\n| four | five |",
      "| a | b |\n|---|---|\n| one\u2028two |  three  |\n| four | five |",
    ],
    ["## One<br/>two", "## One\u2028two"],
    ["one<br>two</br>three", "one  \ntwo  \nthree"],
    // Cells and items stand apart, and indentation makes no code of them.
    ["<table>\n<tr><td>one</td><td>two</td></tr></table>", "\n\n\n\n\n one  two \n\n\n\n"],
    ["<ul><li>one</li><li>two</li></ul>", "\n\n\n\none\n\n\n\ntwo\n\n\n\n"],
    [
      '<p align="center">\n    <img src="https://example.com/a.png">\n</p>',
      "\n\n\n![](<https://example.com/a.png>)\n\n\n",
    ],
    ["<details>\n<summary> Log </summary>\nmore", "\n\n\n\n\n**Log**\n\n\nmore"],
  ])("keeps the shape of what HTML stands in: %j", (markdown, shown) => {
    expect(markdownWithHtml(markdown)).toBe(shown);
  });

  it("collects HTML and Markdown screenshots while leaving inline and fenced code literal", () => {
    const markdown =
      '```html\n<img src="literal.png">\n```\n\nUse `<img src="inline.png">` here.\n\n<img src="one.png">\n\n![Two](two.png)\n\n<img src="one.png">';
    expect(markdownImageSources(markdown)).toEqual(["one.png", "two.png"]);
    const result = markdownWithHtml(markdown);
    expect(result).toContain('```html\n<img src="literal.png">\n```');
    expect(result).toContain('`<img src="inline.png">`');
  });
});
