import { describe, expect, it } from "vite-plus/test";

import { savedCodexReply, withoutChatGptAppMarks, withoutClaudeMemoryMarks } from "./replyMarks.ts";

describe("withoutChatGptAppMarks", () => {
  it("never shows part of a mark while the reply streams", () => {
    const reply =
      "Set.\n\u{e200}genui\u{e202}{}\u{e201} Sunny \u{e200}cite\u{e202}turn0search0\u{e201}.";
    const shown = Array.from({ length: reply.length + 1 }, (_, end) =>
      withoutChatGptAppMarks(reply.slice(0, end)),
    );
    expect(shown.at(-1)).toBe("Set.\n Sunny.");
    expect(shown.join("")).not.toMatch(/[\u{e200}-\u{e202}{]|genui|cite/u);
  });

  it("keeps icon characters and other marks", () => {
    for (const text of ["\u{e200} folder icon", "\u{e200}entity\u{e202}Paris\u{e201}"]) {
      expect(withoutChatGptAppMarks(text)).toBe(text);
    }
  });
});

describe("examples of provider marks", () => {
  it("keeps code and the rest of the answer when importing a Codex session", () => {
    const citation =
      "<oai-mem-citation>\n<citation_entries>notes.md:1</citation_entries>\n</oai-mem-citation>";
    const example =
      "Search for `<oai-mem-citation>`.\n\n~~~xml\n" + citation + "\n~~~\nKeep this paragraph.";
    expect(savedCodexReply(example + "\n\n" + citation)).toBe(example);
    const explanation = "The tag <oai-mem-citation> opens the list.";
    expect(savedCodexReply(explanation)).toBe(explanation);
    expect(savedCodexReply(explanation + "\n" + citation)).toBe(explanation);
  });

  it("does not close an unmatched memory tag with a literal example", () => {
    const open = "<oai-mem-citation>";
    const close = "</oai-mem-citation>";
    for (const example of ["`" + close + "`", "\n~~~xml\n" + close + "\n~~~"]) {
      const explanation = `The tag ${open} opens the list. Keep these words. Close it with ${example}`;
      expect(savedCodexReply(explanation + "\n" + open + "notes" + close)).toBe(explanation);
    }
  });

  it("leaves source marks inside a code sample alone even as the sample streams", () => {
    const source = "\u{e200}cite\u{e202}turn0search0\u{e201}";
    const sample = "```txt\n" + source + "\n```";
    for (let end = 0; end <= sample.length; end++) {
      expect(withoutChatGptAppMarks(sample.slice(0, end))).toBe(sample.slice(0, end));
    }
    expect(withoutChatGptAppMarks(sample + "\nDone " + source)).toBe(sample + "\nDone");
  });

  it("keeps marks in indented code and strips them in the next paragraph", () => {
    const sample =
      "Example:\n\n    <cc-memory>keep</cc-memory>\n    <oai-mem-citation>notes</oai-mem-citation>";
    expect(withoutClaudeMemoryMarks(sample + "\n<cc-memory>text</cc-memory>")).toBe(
      sample + "\ntext",
    );
    expect(savedCodexReply(sample + "\n<oai-mem-citation>hide</oai-mem-citation>")).toBe(sample);
  });

  it("preserves Claude examples and similarly named elements beside real marks", () => {
    const mark = '<cc-memory filenames="tests.md">Run tests</cc-memory>';
    const example =
      "`" + mark + "` and <cc-memory-cache>on</cc-memory-cache>\n\n```xml\n" + mark + "\n```";
    expect(withoutClaudeMemoryMarks(example + "\n" + mark)).toBe(example + "\nRun tests");
  });
});
