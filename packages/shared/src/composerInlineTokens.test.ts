import { describe, expect, it } from "vite-plus/test";

import { collectComposerInlineTokens, SKILL_MENTION_PATTERN } from "./composerInlineTokens.ts";
import { serializeComposerFileLink } from "./composerTrigger.ts";
import { resolveMarkdownFileLinkTarget } from "./markdownLinks.ts";
import { startCpuTimer } from "./testing/cpuTime.ts";

describe("collectComposerInlineTokens", () => {
  it.each([
    "C#/Program.cs",
    "docs/R&D/notes.md",
    "docs/Bob's notes.md",
    "docs/a,b.ts",
    "docs/100%.md",
    "docs/why?.md",
    "icon@2x.png",
    "reports:final.md",
    "file:notes.md",
  ])("opens a sent link to %s and recognises the chip when editing", (path) => {
    const link = serializeComposerFileLink(path);
    const destination = /\]\((.*)\)$/.exec(link)?.[1];
    const target = resolveMarkdownFileLinkTarget(destination, "/workspace");
    expect(target?.replace("/./", "/")).toBe(`/workspace/${path}`);
    expect(collectComposerInlineTokens(`inspect ${link} please`)).toMatchObject([
      { type: "mention", value: path, source: link },
    ]);
  });

  it("keeps an explicit authored relative path when it needs no serializer prefix", () => {
    expect(collectComposerInlineTokens("inspect [a.ts](./src/a.ts) please")).toMatchObject([
      { type: "mention", value: "./src/a.ts" },
    ]);
  });

  it.each([
    ["Run $review, then stop.", ["review"]],
    ["Run $review.", ["review"]],
    ["(see $review) and $pdf:pdf; then $deploy: now", ["review", "pdf:pdf", "deploy"]],
    ['He said "use $review".', ["review"]],
    ["先运行 $review，再运行 $deploy。", ["review", "deploy"]],
    ["It costs $20k, $100M. or $1e6; and $3.50", []],
    ["Open $review.md or $review's page, or $review/notes", []],
  ])("finds the skills in %j", (text, names) => {
    expect([...text.matchAll(SKILL_MENTION_PATTERN)].map((match) => match[2])).toEqual(names);
    expect(
      collectComposerInlineTokens(`${text} `).flatMap((token) =>
        token.type === "skill" ? [token.value] : [],
      ),
    ).toEqual(names);
  });

  it.each(["帮我看看", "对比，", "見て", "확인"])(
    "keeps a picked file as a chip after %j",
    (before) => {
      expect(collectComposerInlineTokens(`${before}[a.ts](src/a.ts) `)).toEqual([
        {
          type: "mention",
          value: "src/a.ts",
          source: "[a.ts](src/a.ts)",
          start: before.length,
          end: before.length + 16,
        },
      ]);
      expect(collectComposerInlineTokens("x[a.ts](src/a.ts) ")).toEqual([]);
    },
  );

  it("leaves a name that may go on as text while it is typed", () => {
    expect(collectComposerInlineTokens("Run $pdf")).toEqual([]);
    expect(collectComposerInlineTokens("Run $pdf:")).toEqual([]);
    expect(collectComposerInlineTokens("Open $review.")).toEqual([]);
    expect(collectComposerInlineTokens("Check $review'")).toEqual([]);
    expect(collectComposerInlineTokens("Run $pdf,")).toEqual([]);
    expect(collectComposerInlineTokens("Run $pdf, ")).toMatchObject([
      { type: "skill", value: "pdf", source: "$pdf", start: 4, end: 8 },
    ]);
    expect(collectComposerInlineTokens("先运行 $review，")).toMatchObject([
      { type: "skill", value: "review", source: "$review", start: 4, end: 11 },
    ]);
  });

  it("collects file links, mentions, and skills with source ranges", () => {
    const text = "Use $ui and inspect [Chat.tsx](src/Chat.tsx) with @AGENTS.md please";

    expect(collectComposerInlineTokens(text)).toEqual([
      {
        type: "skill",
        value: "ui",
        source: "$ui",
        start: 4,
        end: 7,
      },
      {
        type: "mention",
        value: "src/Chat.tsx",
        source: "[Chat.tsx](src/Chat.tsx)",
        start: 20,
        end: 44,
      },
      {
        type: "mention",
        value: "AGENTS.md",
        source: "@AGENTS.md",
        start: 50,
        end: 60,
      },
    ]);
  });

  it.each(["$", "€", "£", "¥", "₹", "₩", "₿", "𑿝"])(
    "collects %s skill names that begin with a digit",
    (prefix) => {
      expect(collectComposerInlineTokens(`Use ${prefix}2spec next`)).toEqual([
        {
          type: "skill",
          value: "2spec",
          source: `${prefix}2spec`,
          start: 4,
          end: 9 + prefix.length,
        },
      ]);
    },
  );

  it.each(["€", "£", "¥", "₹", "₩", "₿", "𑿝"])("leaves %s currency amounts as text", (prefix) => {
    expect(
      collectComposerInlineTokens(
        `${prefix}20 ${prefix}1_000 ${prefix}20k ${prefix}100M ${prefix}1e6 `,
      ),
    ).toEqual([]);
  });

  it("leaves digits-only dollar amounts and compact monetary expressions as text", () => {
    expect(collectComposerInlineTokens("I'll pay $20 tomorrow")).toEqual([]);
    expect(collectComposerInlineTokens("Budget is $1_000 total")).toEqual([]);
    expect(collectComposerInlineTokens("Budget is $20k tomorrow")).toEqual([]);
    expect(collectComposerInlineTokens("Cost is $100M total")).toEqual([]);
    expect(collectComposerInlineTokens("Limit is $1e6 here")).toEqual([]);
  });

  it("does not convert incomplete trailing tokens", () => {
    expect(collectComposerInlineTokens("Use $ui")).toEqual([]);
    expect(collectComposerInlineTokens("Inspect @AGENTS.md")).toEqual([]);
  });

  it("keeps the delimiter after a token outside its source range", () => {
    const text = "Inspect [package.json](package.json) next";

    expect(collectComposerInlineTokens(text)).toEqual([
      {
        type: "mention",
        value: "package.json",
        source: "[package.json](package.json)",
        start: 8,
        end: 36,
      },
    ]);
    expect(text.slice(36)).toBe(" next");
  });

  it("preserves a confirmed pill when only its trailing delimiter is removed", () => {
    const withDelimiter = "[package.json](package.json) ";
    const confirmed = collectComposerInlineTokens(withDelimiter);

    expect(
      collectComposerInlineTokens(withDelimiter.trimEnd(), { preserveTrailingFrom: confirmed }),
    ).toEqual([
      {
        type: "mention",
        value: "package.json",
        source: "[package.json](package.json)",
        start: 0,
        end: 28,
      },
    ]);
  });

  it("does not preserve a pill after its source is edited", () => {
    const confirmed = collectComposerInlineTokens("[package.json](package.json) ");

    expect(
      collectComposerInlineTokens("[package.json](package-json)", {
        preserveTrailingFrom: confirmed,
      }),
    ).toEqual([]);
  });

  it("ignores normal web links", () => {
    expect(collectComposerInlineTokens("Read [docs](https://example.com) first")).toEqual([]);
  });

  it.each(["@expo/ui", "@jane/foo.js", "@scope/pkg/sub/path"])(
    "keeps scoped package reference %s as plain text",
    (reference) => {
      expect(collectComposerInlineTokens(`Install ${reference} next`)).toEqual([]);
    },
  );

  it("keeps scoped package references plain across incomplete input and IME whitespace", () => {
    expect(collectComposerInlineTokens("Install @expo/ui")).toEqual([]);
    expect(collectComposerInlineTokens("入力 @expo/ui　を追加")).toEqual([]);
  });

  it.each([
    ["Read @AGENTS.md. Thanks", "AGENTS.md"],
    ["see @./src/a.ts, please", "./src/a.ts"],
    ["Is it @./src/a.ts?! Yes", "./src/a.ts"],
    ["Look (at @./src/a.ts). Next", "./src/a.ts"],
    ["Check @dir/file(1). Next", "dir/file(1)"],
    ["Check @a)(b) Next", "a)(b)"],
    ["看 @./src/a.ts。 然后", "./src/a.ts"],
  ])("leaves the punctuation behind a typed file path out of it: %s", (text, path) => {
    const start = text.indexOf("@");
    expect(collectComposerInlineTokens(text)).toEqual([
      {
        type: "mention",
        value: path,
        source: `@${path}`,
        start,
        end: start + path.length + 1,
      },
    ]);
  });

  it("keeps punctuation inside a quoted path, and makes no path of dots or a package", () => {
    expect(collectComposerInlineTokens('Read @"AGENTS.md." Thanks')).toMatchObject([
      { value: "AGENTS.md.", source: '@"AGENTS.md."' },
    ]);
    expect(collectComposerInlineTokens("Ignore @... and @expo/ui, next")).toEqual([]);
  });

  it("keeps bare non-scoped file paths as mentions", () => {
    expect(collectComposerInlineTokens("Inspect @README.md next")).toEqual([
      {
        type: "mention",
        value: "README.md",
        source: "@README.md",
        start: 8,
        end: 18,
      },
    ]);
  });

  it("keeps canonical file links for scoped paths as mentions", () => {
    expect(collectComposerInlineTokens("Inspect [sub](@scope/pkg/sub) next")).toEqual([
      {
        type: "mention",
        value: "@scope/pkg/sub",
        source: "[sub](@scope/pkg/sub)",
        start: 8,
        end: 29,
      },
    ]);
  });

  it("allows ambiguous scoped paths through explicit quoted mentions", () => {
    expect(collectComposerInlineTokens('Inspect @"expo/ui" next')).toEqual([
      {
        type: "mention",
        value: "expo/ui",
        source: '@"expo/ui"',
        start: 8,
        end: 18,
      },
    ]);
  });

  it("still collects a file link whose label is at the length cap", () => {
    const label = `${"a".repeat(508)}.tsx`;
    const tokens = collectComposerInlineTokens(`see [${label}](src/${label}) ok`);

    expect(tokens).toHaveLength(1);
    expect(tokens[0]?.value).toBe(`src/${label}`);
  });

  it("leaves a file link past the label cap as plain text", () => {
    const label = `${"a".repeat(509)}.tsx`;
    expect(collectComposerInlineTokens(`see [${label}](src/${label}) ok`)).toEqual([]);
  });

  it("collects a file link after an unclosed bracket", () => {
    expect(collectComposerInlineTokens("See [WIP and [app.ts](src/app.ts) please")).toEqual([
      {
        type: "mention",
        value: "src/app.ts",
        source: "[app.ts](src/app.ts)",
        start: 13,
        end: 33,
      },
    ]);
  });

  it.each([
    ["看[app.ts](未完成，", "src/app.ts"],
    ["[draft.md](wip,", "src/app.ts"],
    ["[draft.md](wip,", "src/two words.ts"],
    ["文[a.md](草稿、".repeat(5_000), "src/app.ts"],
  ])("keeps the next file link after an unfinished destination (case %#)", (before, path) => {
    const link = serializeComposerFileLink(path);
    expect(collectComposerInlineTokens(before + link + " ")).toEqual([
      {
        type: "mention",
        value: path,
        source: link,
        start: before.length,
        end: before.length + link.length,
      },
    ]);
  });

  it("keeps literal brackets and parentheses in a pasted destination", () => {
    const link = "[app.ts](docs/表、[draft](v2%29/app.ts)";
    expect(collectComposerInlineTokens(link + " ")).toMatchObject([
      { type: "mention", value: "docs/表、[draft](v2)/app.ts", source: link },
    ]);
  });

  it("leaves a context reference link alone", () => {
    expect(
      collectComposerInlineTokens("see [checkout.png](t3-context://v1/image/ctx_abc) ok"),
    ).toEqual([]);
    expect(collectComposerInlineTokens("see ![ctx_abc](t3-context://v1/image/ctx_abc) ok")).toEqual(
      [],
    );
  });

  it("stays fast on unterminated bracket runs", () => {
    // Unbounded, the label body rescanned the rest of the text from every
    // whitespace: this input took seconds.
    const spent = startCpuTimer();
    expect(collectComposerInlineTokens(" [[".repeat(40_000))).toEqual([]);
    expect(spent()).toBeLessThan(1_000);
  });

  it("does not treat protocol-relative links as file mentions", () => {
    expect(collectComposerInlineTokens("[example.com](//example.com/docs) please")).toEqual([]);
  });

  it.each([
    [String.raw`@"C:\My Files\notes.md"`, String.raw`C:\My Files\notes.md`],
    [String.raw`@"C:\\My Files\\notes.md"`, String.raw`C:\My Files\notes.md`],
    [String.raw`@"docs/My \"draft\".md"`, 'docs/My "draft".md'],
  ])("decodes quoted file mention %s without losing path characters", (source, value) => {
    expect(collectComposerInlineTokens(`${source} `)).toEqual([
      {
        type: "mention",
        value,
        source,
        start: 0,
        end: source.length,
      },
    ]);
  });

  it.each(["docs/🧪 @abc final.md", "docs/use $ui kit.md"])(
    "does not emit nested tokens inside a file link label: %s",
    (path) => {
      const link = serializeComposerFileLink(path);
      expect(collectComposerInlineTokens(`${link} remainder`)).toEqual([
        {
          type: "mention",
          value: path,
          source: link,
          start: 0,
          end: link.length,
        },
      ]);
    },
  );

  it("keeps only the preserved trailing file link when its label contains a bare mention", () => {
    const path = "docs/🧪 @abc final.md";
    const link = serializeComposerFileLink(path);
    const confirmed = collectComposerInlineTokens(`${link} `);

    expect(collectComposerInlineTokens(link, { preserveTrailingFrom: confirmed })).toEqual([
      {
        type: "mention",
        value: path,
        source: link,
        start: 0,
        end: link.length,
      },
    ]);
  });

  it("does not turn the first word of a bracketed chat description into a file chip", () => {
    expect(collectComposerInlineTokens("open @[chat with black hole] please ")).toEqual([]);
    // A plain mention beside it still is one.
    expect(
      collectComposerInlineTokens("@[black hole] and @AGENTS.md ").map((token) => token.value),
    ).toEqual(["AGENTS.md"]);
  });
});
