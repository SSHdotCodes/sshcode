import remarkParse from "remark-parse";
import { unified } from "unified";
import { describe, expect, it } from "vite-plus/test";

import {
  detectComposerEmojiTrigger,
  detectComposerTrigger,
  isForkComposerCommand,
  isTriggerAtPromptStart,
  serializeComposerFileLink,
} from "./composerTrigger.ts";
import { resolveMarkdownFileLinkTarget } from "./markdownLinks.ts";

describe("detectComposerTrigger", () => {
  it.each([
    ["", true],
    ["  ", true],
    ["\t\n  ", true],
    ["\u00a0", true],
    ["Use ", false],
    ["Use\n  ", false],
    ["\uFFFC ", false],
  ] as const)("checks for leading commands after %j", (prefix, atStart) => {
    const text = `${prefix}/deb more`;
    const trigger = detectComposerTrigger(text, text.indexOf(" more"))!;
    expect(trigger.kind).toBe("slash-command");
    expect(isTriggerAtPromptStart(text, trigger)).toBe(atStart);
    expect(text.slice(trigger.rangeStart, trigger.rangeEnd)).toBe("/deb");
  });

  it.each(["Use ", "Use\t", "Use\n  "])("detects inline slash skills after %j", (prefix) => {
    const text = `${prefix}/skill:review later`;
    const cursor = `${prefix}/skill:review`.length;
    expect(detectComposerTrigger(text, cursor)).toEqual({
      kind: "slash-command",
      query: "skill:review",
      rangeStart: prefix.length,
      rangeEnd: cursor,
    });
  });

  it.each(["/Model opus", "/MODEL opus"])(
    "opens the model picker for capitalized %j the same as /model",
    (text) => {
      expect(detectComposerTrigger(text, text.length)).toMatchObject({
        kind: "slash-model",
        query: "opus",
      });
    },
  );

  it.each(["Use /", "Use /review"])("detects the inline slash token in %j", (text) => {
    expect(detectComposerTrigger(text, text.length)).toEqual({
      kind: "slash-command",
      query: text.slice(5),
      rangeStart: 4,
      rangeEnd: text.length,
    });
  });

  it.each(["Use/review", "https://example.com/review", "Use /review "])(
    "does not trigger for %j",
    (text) => expect(detectComposerTrigger(text, text.length)).toBeNull(),
  );

  it.each([
    "￥99/月",
    "₹२०/माह",
    "¥5+税",
    "$12.50/month",
    "€5,20/kg",
    "$3/$15",
    "$2.50/$10,",
    "£1,200/$1,500",
  ])("leaves the skill menu closed for %s", (price) => {
    for (let cursor = 2; cursor <= price.length; cursor++) {
      expect(detectComposerTrigger(price, cursor)).toBeNull();
    }
  });

  it("allows names starting with a digit", () => {
    expect(detectComposerTrigger("$2spec", 6)?.kind).toBe("skill");
  });

  it.each(["$", "€", "£", "¥", "₹", "₩", "₿", "𑿝"])(
    "detects %s skill prefixes and their source range",
    (prefix) => {
      const text = `Use ${prefix}review`;
      expect(detectComposerTrigger(text, text.length)).toEqual({
        kind: "skill",
        query: "review",
        rangeStart: 4,
        rangeEnd: text.length,
      });
    },
  );
});

describe("a reference in Chinese, Japanese or Korean text, which has no spaces", () => {
  it.each(["帮我看看", "了解，", "見て", "확인", "对比 [old.ts](src/old.ts) 和"])(
    "finds the @ after %j",
    (before) => {
      const text = `${before}@src/ma`;
      expect(detectComposerTrigger(text, text.length)).toEqual({
        kind: "path",
        query: "src/ma",
        rangeStart: before.length,
        rangeEnd: text.length,
      });
      expect(detectComposerTrigger(`${before}@[black hole`, before.length + 12)?.kind).toBe("chat");
    },
  );

  it.each(["me@example.com", "react@19", "@docs/说明@2x"])("leaves %j as it was", (text) => {
    const trigger = detectComposerTrigger(text, text.length);
    expect(trigger?.rangeStart ?? null).toBe(text.startsWith("@") ? 0 : null);
  });
});

describe("serializeComposerFileLink", () => {
  it("keeps character references literal in the rendered file label and target", () => {
    const source = serializeComposerFileLink("docs/R&copy;.md");
    const paragraph = unified().use(remarkParse).parse(source).children[0];
    const link = paragraph?.type === "paragraph" ? paragraph.children[0] : undefined;
    if (link?.type !== "link") throw new Error("Expected a Markdown link");
    expect(link.children).toMatchObject([{ type: "text", value: "R&copy;.md" }]);
    const target = resolveMarkdownFileLinkTarget(link.url, "/workspace");
    expect(target?.replace("/./", "/")).toBe("/workspace/docs/R&copy;.md");
  });

  it("uses the basename as the markdown label", () => {
    expect(serializeComposerFileLink("path/to/package.json")).toBe(
      "[package.json](path/to/package.json)",
    );
  });

  it.each(["reports:final.md", "file:notes.md"])("disambiguates the colon filename %s", (path) => {
    const link = serializeComposerFileLink(path);
    expect(link).toBe(`[${path}](./${path})`);
    expect(resolveMarkdownFileLinkTarget(`./${path}`, "/workspace")?.replace("/./", "/")).toBe(
      `/workspace/${path}`,
    );
  });

  it("encodes markdown-sensitive destination characters", () => {
    expect(serializeComposerFileLink("docs/My File (draft).md")).toBe(
      "[My File (draft).md](./docs/My%20File%20%28draft%29.md)",
    );
  });

  it("supports windows paths", () => {
    expect(serializeComposerFileLink("C:\\repo\\src\\index.ts")).toBe(
      "[index.ts](C:%5Crepo%5Csrc%5Cindex.ts)",
    );
  });

  it("preserves paths that legitimately start with an at sign", () => {
    expect(serializeComposerFileLink("@scope/package.json")).toBe(
      "[package.json](./@scope/package.json)",
    );
  });
});

describe("detectComposerEmojiTrigger", () => {
  it.each(["", "nice ", "nice\n", "(", "[", "{", "\uFFFC"])("detects :ta after %j", (prefix) => {
    const text = `${prefix}:ta later`;
    expect(detectComposerEmojiTrigger(text, prefix.length + 3)).toEqual({
      kind: "emoji",
      query: "ta",
      rangeStart: prefix.length,
      rangeEnd: prefix.length + 3,
    });
  });
  it.each([":+1", ":100", ":thumbs_up", ":heart", ":t"])("supports %s", (text) => {
    expect(detectComposerEmojiTrigger(text, text.length)?.query).toBe(text.slice(1));
  });
  it.each([
    ":",
    ":tada:",
    ":ta ",
    "10:30",
    "at 10:30",
    "https://example.com/:ta",
    "https://:ta",
    "www.example.com/:ta",
    "word:ta",
    "\\:ta",
    "name::ta",
    "` :ta",
    "``code ` :ta",
    "```js\n:ta",
    "~~~\n:ta",
    "````\n```\n:ta",
    "`code\nover two lines :ta",
    "```\n\n:ta",
    "    :ta",
    "\t:ta",
  ])("ignores %j", (text) => {
    expect(detectComposerEmojiTrigger(text, text.length)).toBeNull();
  });
  it.each([
    "`code` :ta",
    "``code ` ticks`` :ta",
    "```\ncode\n```\n:ta",
    "~~~\ncode\n~~~\n:ta",
    "\\` literal :ta",
    "a stray ` tick\n\n:ta",
    "```npm i``` works\n:ta",
  ])("resumes after code in %j", (text) => {
    expect(detectComposerEmojiTrigger(text, text.length)?.query).toBe("ta");
  });
  it("clamps non-finite and out-of-range cursor positions", () => {
    expect(detectComposerEmojiTrigger(":ta", Infinity)?.query).toBe("ta");
    expect(detectComposerEmojiTrigger(":ta", 100)?.query).toBe("ta");
    expect(detectComposerEmojiTrigger(":ta", -1)).toBeNull();
  });
});

describe("a chat described in brackets", () => {
  const at = (text: string) => detectComposerTrigger(text, text.length);

  it("holds spaces, and spans the bracket from its @", () => {
    expect(at("see @[chat with black hole muse wonder")).toEqual({
      kind: "chat",
      query: "chat with black hole muse wonder",
      rangeStart: 4,
      rangeEnd: 38,
    });
    // An opened bracket with nothing in it yet already lists chats.
    expect(at("@[")).toEqual({ kind: "chat", query: "", rangeStart: 0, rangeEnd: 2 });
  });

  it("stays active just past the closing bracket, and covers it", () => {
    const text = "@[black hole sim] ";
    expect(detectComposerTrigger(text, 17)).toEqual({
      kind: "chat",
      query: "black hole sim",
      rangeStart: 0,
      rangeEnd: 17,
    });
    // One character further the description is finished prose.
    expect(detectComposerTrigger(text, 18)).toBeNull();
  });

  it("takes the whole bracket when the caret is inside a closed one", () => {
    expect(detectComposerTrigger("ask @[black hole sim] now", 12)).toEqual({
      kind: "chat",
      query: "black hole sim",
      rangeStart: 4,
      rangeEnd: 21,
    });
    // Unclosed, only what is before the caret describes the chat.
    expect(detectComposerTrigger("ask @[black hole sim now", 16)?.query).toBe("black hole");
  });

  it("needs the @[ at the start of a word, on the caret's own line", () => {
    expect(at("mail@[x")).toBeNull();
    expect(at("@[first line\nsecond")).toBeNull();
    expect(at("@[one] and [two]")).toBeNull();
    expect(at(`@[${"long ".repeat(50)}`)).toBeNull();
    // A second bracket is its own description.
    expect(at("@[one] @[two words")?.query).toBe("two words");
  });

  it("leaves the plain @ picker and its paths alone", () => {
    expect(at("@src/file")?.kind).toBe("path");
    expect(at("@")?.kind).toBe("path");
    expect(detectComposerTrigger("@src/file", 9)?.kind).toBe("path");
  });

  it("counts a chip as part of the word it stands in", () => {
    expect(detectComposerTrigger("\uFFFC@[x y", 6)).toBeNull();
  });
});

describe("isForkComposerCommand", () => {
  it("matches only a standalone /fork command", () => {
    expect(isForkComposerCommand("/fork")).toBe(true);
    expect(isForkComposerCommand("  /FORK\n")).toBe(true);
    expect(isForkComposerCommand("/fork now")).toBe(false);
    expect(isForkComposerCommand("please /fork")).toBe(false);
    expect(isForkComposerCommand("/forking")).toBe(false);
  });
});
