import { describe, expect, it } from "vite-plus/test";

import {
  sideChatPromptAbout,
  splitSideChatQuote,
  SIDE_CHAT_QUOTE_MAX_CHARS,
} from "./sideChatQuote.ts";

const LEAD = "About this part of your answer:";

describe("sideChatPromptAbout", () => {
  it("returns the question alone when there is no quote", () => {
    expect(sideChatPromptAbout(null, "question?")).toBe("question?");
    expect(sideChatPromptAbout("", "question?")).toBe("question?");
    expect(sideChatPromptAbout("   ", "question?")).toBe("question?");
    expect(sideChatPromptAbout("\n \n", "question?")).toBe("question?");
  });

  it("quotes a single line under the lead", () => {
    expect(sideChatPromptAbout("hello", "question?")).toBe(
      `${LEAD}\n> hello\n\nquestion?`,
    );
  });

  it("trims the quote before quoting it", () => {
    expect(sideChatPromptAbout("  hello  ", "question?")).toBe(
      `${LEAD}\n> hello\n\nquestion?`,
    );
  });

  it("prefixes every line of a multi-line quote", () => {
    expect(sideChatPromptAbout("line1\nline2", "question?")).toBe(
      `${LEAD}\n> line1\n> line2\n\nquestion?`,
    );
  });

  it("keeps blank lines inside the quote as quote lines", () => {
    expect(sideChatPromptAbout("a\n\nb", "question?")).toBe(
      `${LEAD}\n> a\n> \n> b\n\nquestion?`,
    );
  });

  it("adds a second quote marker to a quote that already starts with one", () => {
    expect(sideChatPromptAbout("> nested", "question?")).toBe(
      `${LEAD}\n> > nested\n\nquestion?`,
    );
  });

  it("does not treat a question starting with a quote marker as part of the quote", () => {
    expect(sideChatPromptAbout("hello", "> not quote")).toBe(
      `${LEAD}\n> hello\n\n> not quote`,
    );
  });

  it("keeps a quote of exactly the maximum length uncut", () => {
    const quote = "x".repeat(SIDE_CHAT_QUOTE_MAX_CHARS);
    expect(sideChatPromptAbout(quote, "q")).toBe(`${LEAD}\n> ${quote}\n\nq`);
  });

  it("cuts a longer quote at the maximum length with an ellipsis", () => {
    const quote = "x".repeat(SIDE_CHAT_QUOTE_MAX_CHARS + 1);
    expect(sideChatPromptAbout(quote, "q")).toBe(
      `${LEAD}\n> ${"x".repeat(SIDE_CHAT_QUOTE_MAX_CHARS)}…\n\nq`,
    );
  });

  it("cuts a long multi-line quote mid-quote and keeps the line structure", () => {
    const quote = `${"a".repeat(1999)}\n${"b".repeat(10)}`;
    expect(sideChatPromptAbout(quote, "q")).toBe(
      `${LEAD}\n> ${"a".repeat(1999)}\n> …\n\nq`,
    );
  });

  it("keeps short unicode quotes whole", () => {
    expect(sideChatPromptAbout("😀 hello", "q")).toBe(`${LEAD}\n> 😀 hello\n\nq`);
  });
  it("does not split a surrogate pair when cutting a long quote", () => {
    const quote = "a".repeat(1999) + "😀";
    expect(sideChatPromptAbout(quote, "q")).toBe(`${LEAD}\n> ${"a".repeat(1999)}…\n\nq`);
  });

  it("keeps a surrogate pair that ends exactly at the cut", () => {
    const quote = "a".repeat(1998) + "😀" + "b".repeat(5);
    expect(sideChatPromptAbout(quote, "q")).toBe(`${LEAD}\n> ${"a".repeat(1998)}😀…\n\nq`);
  });
});

describe("splitSideChatQuote", () => {
  it("returns plain text as the question with no quote", () => {
    expect(splitSideChatQuote("plain text")).toEqual({ quote: null, question: "plain text" });
    expect(splitSideChatQuote("")).toEqual({ quote: null, question: "" });
  });

  it("rejects a lead without a quoted line", () => {
    const text = `${LEAD}\nplain`;
    expect(splitSideChatQuote(text)).toEqual({ quote: null, question: text });
  });

  it("rejects a quote that is not followed by a blank line", () => {
    const text = `${LEAD}\n> q`;
    expect(splitSideChatQuote(text)).toEqual({ quote: null, question: text });
  });

  it("reads an empty quoted line as an empty quote", () => {
    expect(splitSideChatQuote(`${LEAD}\n> \n\nq`)).toEqual({ quote: "", question: "q" });
  });

  it("round-trips every prompt built by sideChatPromptAbout", () => {
    const cases: Array<[string | null, string]> = [
      [null, "question?"],
      ["", "question?"],
      ["   ", "question?"],
      ["hello", "question?"],
      ["  hello  ", "question?"],
      ["line1\nline2", "question?"],
      ["a\n\nb", "question?"],
      ["> nested", "question?"],
      ["hello", "> not quote"],
      ["😀 hello", "q"],
      ["x".repeat(SIDE_CHAT_QUOTE_MAX_CHARS), "q"],
      ["x".repeat(SIDE_CHAT_QUOTE_MAX_CHARS + 1), "q"],
      [`${"a".repeat(1999)}\n${"b".repeat(10)}`, "q"],
    ];
    for (const [quote, question] of cases) {
      const split = splitSideChatQuote(sideChatPromptAbout(quote, question));
      const expectedQuote =
        quote === null || quote.trim().length === 0
          ? null
          : quote.trim().length > SIDE_CHAT_QUOTE_MAX_CHARS
            ? `${quote.trim().slice(0, SIDE_CHAT_QUOTE_MAX_CHARS)}…`
            : quote.trim();
      expect(split).toEqual({ quote: expectedQuote, question });
    }
  });
});
