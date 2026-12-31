import { describe, expect, it } from "vite-plus/test";

import { formatThreadLink, parseThreadLinkHref, relabelThreadLinks } from "./threadLinks.ts";

describe("thread links", () => {
  it("takes the thread id verbatim, percent escapes included", () => {
    expect(parseThreadLinkHref("t3-thread://v1/mcp:1234")).toBe("mcp:1234");
    expect(parseThreadLinkHref("t3-thread://v1/thread:delegated-task:mcp%3A1")).toBe(
      "thread:delegated-task:mcp%3A1",
    );
  });

  it("rejects other links and an empty id", () => {
    expect(parseThreadLinkHref("https://t3.codes")).toBeNull();
    expect(parseThreadLinkHref("t3-thread://v1/")).toBeNull();
    expect(parseThreadLinkHref("t3-thread://v1/ ")).toBeNull();
  });

  it("resolves a percent-encoded id when the id as written names no thread", () => {
    const titles = new Map([
      ["thread:project:1", "Decoded"],
      ["provider%3A1", "Literal escape"],
    ]);
    expect(
      relabelThreadLinks(
        "[a](t3-thread://v1/thread%3Aproject%3A1) [b](t3-thread://v1/provider%3A1)",
        (threadId) => titles.get(threadId),
      ),
    ).toBe(
      "[Decoded](t3-thread://v1/thread:project:1) [Literal escape](t3-thread://v1/provider%3A1)",
    );
    // A thread with an empty title still exists, so its link is not redirected.
    const untitled = new Map([
      ["a%3A1", ""],
      ["a:1", "Other"],
    ]);
    expect(
      relabelThreadLinks("[Kept](t3-thread://v1/a%3A1)", (threadId) => untitled.get(threadId)),
    ).toBe("[Kept](t3-thread://v1/a%3A1)");
  });

  it("leaves links inside code spans and fences as written", () => {
    const markdown = [
      "Live [old](t3-thread://v1/t1), literal `[old](t3-thread://v1/t1)`.",
      "```md",
      "[old](t3-thread://v1/t1)",
      "```",
      "After [old](t3-thread://v1/t1)",
    ].join("\n");
    expect(relabelThreadLinks(markdown, () => "New")).toBe(
      [
        "Live [New](t3-thread://v1/t1), literal `[old](t3-thread://v1/t1)`.",
        "```md",
        "[old](t3-thread://v1/t1)",
        "```",
        "After [New](t3-thread://v1/t1)",
      ].join("\n"),
    );
  });

  it("formats a label that would otherwise break the Markdown link", () => {
    expect(formatThreadLink("t1", "Fix [ci] \\ build")).toBe("[Fix ci build](t3-thread://v1/t1)");
    expect(formatThreadLink("t1", " ] ")).toBe("[t1](t3-thread://v1/t1)");
  });

  const after = "See [old](t3-thread://v1/t1)";
  const hidden = "[literal](t3-thread://v1/in-code)";
  it.each(
    [
      ["```ts", 'const fence = "```";', hidden, "```", after],
      ["> ```ts", '> const fence = "```";', `> ${hidden}`, "> ```", `> ${after}`],
      ["> ```", ` > ${hidden}`, "> ```", after],
      [`    ${hidden}`, after],
      ["Indented code:", "", `\t${hidden}`, after],
      ["Example:", "", "    ```", `    ${hidden}`, "", after],
      [`>     ${hidden}`, "", after],
      ["Keep going", `    ${after}`],
      ["1. Intro", "", `    ${after}`],
      ["- ```bash", "  echo hi", "  ```", "", after],
      ["- > ```md", `  > ${hidden}`, "  > ```", "", after],
      ["1. Run:", "", "    ```bash", '    echo "```"', `    ${hidden}`, "    ```", "", after],
      ["````md", "```", hidden, "````", after],
      ["Use ~~~ to mark it.", after],
      ["```" + hidden + "``` then", after],
      ["Use ```example", hidden, "end``` then", after],
      ["Stray ` tick", "", after, "and `code`"],
      ["Stray ` tick", `# ${after}`, "and `code`"],
      ["Stray ` tick", `- ${after}`, "and `code`"],
      ["Use `example", "```" + hidden + "`", after],
    ].map((lines) => [lines.join("\n")]),
  )("relabels only the link outside code in %j", (markdown) => {
    expect(relabelThreadLinks(markdown, () => "New")).toBe(markdown.replace("[old]", "[New]"));
  });

  it.each(
    [
      ["Stray ` tick", `> ${after} and \`code\``],
      ["> Stray ` tick", `> > ${after} and \`code\``],
      ["- Stray ` tick", `  > ${after} and \`code\``],
      ["> Use `example", `> ${hidden} end\``, `> ${after}`],
      ["> > Use `example", `> > ${hidden} end\``, `> > ${after}`],
      ["> Use `example", `${hidden} end\``, after],
      ["Use `example", `    > ${hidden} end\``, after],
      ["> Use `example", `>     > ${hidden} end\``, `> ${after}`],
      ["> Intro", "Use `example", `> ${hidden} end\``, `> ${after}`],
      ["> > Intro", "> Use `example", `> > ${hidden} end\``, `> > ${after}`],
      ["1. Stray ` tick", `    > ${after} and \`code\``],
      ["1. Intro", "", "    Stray ` tick", `    > ${after} and \`code\``],
      ["- Intro", "", "Use `example", `    > ${hidden} end\``, after],
    ].map((lines) => [lines.join("\n")]),
  )("relabels links outside blockquote code in %j", (markdown) => {
    expect(relabelThreadLinks(markdown, () => "New")).toBe(markdown.replace("[old]", "[New]"));
  });

  it.each(["\r", "\r\n", "\n"])(
    "checks for a paragraph break after the whole indent with %j",
    (eol) => {
      const indent = " ".repeat(700);
      const markdown = [
        "Use `example",
        indent + hidden + " end`",
        "Stray ` tick",
        indent + "1. " + after,
        "and `code`",
      ].join(eol);
      expect(relabelThreadLinks(markdown, () => "New")).toBe(markdown.replace("[old]", "[New]"));
    },
  );

  it("keeps a link literal in a code span right after an escaped backtick", () => {
    for (const ticks of ["`", "``"]) {
      const markdown = "\\`" + ticks + hidden + ticks + " " + after;
      expect(relabelThreadLinks(markdown, () => "New")).toBe(markdown.replace("[old]", "[New]"));
    }
    const markdown = "\\\\``" + after + "`";
    expect(relabelThreadLinks(markdown, () => "New")).toBe(markdown.replace("[old]", "[New]"));
  });

  it.each(["\r", "\r\n", "\n"])("keeps fenced thread links literal with %j line endings", (eol) => {
    const sample = ["Indented:", "", `    ${hidden}`, after].join(eol);
    expect(relabelThreadLinks(sample, () => "New")).toBe(sample.replace("[old]", "[New]"));
    for (const fence of ["~~~", "```"]) {
      const markdown = [fence, hidden, fence, after].join(eol);
      expect(relabelThreadLinks(markdown, () => "New")).toBe(markdown.replace("[old]", "[New]"));
    }
  });

  it("relabels links with the current title and leaves unknown threads alone", () => {
    const titles = new Map([["renamed", "Fix [the] build\nnow"]]);
    expect(
      relabelThreadLinks(
        "See [Old name](t3-thread://v1/renamed) and [Gone](t3-thread://v1/deleted).",
        (threadId) => titles.get(threadId),
      ),
    ).toBe("See [Fix the build now](t3-thread://v1/renamed) and [Gone](t3-thread://v1/deleted).");
  });
});
