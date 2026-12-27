import { describe, expect, it } from "@effect/vitest";

import { displayThreadTitle, privacyLabel } from "../privacy.ts";
import { deriveThreadTitleSeed } from "./threadTitle.ts";

it("displays a new chat without changing the title seed used by title generation", () => {
  const seed = deriveThreadTitleSeed({ text: "", attachments: [] });
  expect(seed).toBe("New thread");
  expect(privacyLabel(false, "Chat", "thread", seed)).toBe("New chat");
  expect(privacyLabel(false, "Project", "project", seed)).toBe("New thread");
  expect(displayThreadTitle("New thread for release planning")).toBe(
    "New thread for release planning",
  );
});

describe("deriveThreadTitleSeed", () => {
  it("prefers normalized message text", () => {
    expect(
      deriveThreadTitleSeed({
        text: "  Investigate\n  login   failures  ",
        attachments: [{ name: "login-error.png" }],
        fallbackLabels: ["Terminal 1"],
      }),
    ).toBe("Investigate login failures");
  });

  it("leaves out a key the message holds, also one the cut would shorten", () => {
    const key = `ghp_${"madeUp0123456789".repeat(2)}`;
    expect(
      deriveThreadTitleSeed({ text: `Use ${key} for the release notes`, attachments: [] }),
    ).toBe("Use [REDACTED] for the release notes");
    expect(
      deriveThreadTitleSeed({
        text: `Please look at the staging database first: psql postgres://me:${key}@db/app`,
        attachments: [],
      }),
    ).not.toContain("ghp_");
  });

  it("uses the first attachment name when text is empty", () => {
    expect(
      deriveThreadTitleSeed({
        text: " \n ",
        attachments: [{ name: "login-error.png" }, { name: "other.png" }],
      }),
    ).toBe("Image: login-error.png");
  });

  it("does not call another file an image", () => {
    expect(
      deriveThreadTitleSeed({ text: "", attachments: [{ type: "file", name: "prices.csv" }] }),
    ).toBe("File: prices.csv");
  });

  it("uses the first non-empty fallback label after text and attachments", () => {
    expect(
      deriveThreadTitleSeed({
        text: "",
        attachments: [],
        fallbackLabels: [null, "  ", "Terminal 1"],
      }),
    ).toBe("Terminal 1");
  });

  it("seeds a chip-only message with the chip's label", () => {
    expect(
      deriveThreadTitleSeed({
        text: "[AI Garden Log megathread](t3-context://v1/thread/thread-1)",
        attachments: [],
      }),
    ).toBe("AI Garden Log megathread");
  });

  it("uses file chip labels before truncating, including the last chip in a trimmed prompt", () => {
    expect(
      deriveThreadTitleSeed({
        text: "Read [market notes.txt](market%20notes.txt) then check [fruit.ts](src/fruit.ts)",
        attachments: [],
      }),
    ).toBe("Read market notes.txt then check fruit.ts");
  });

  it("leaves ordinary links and @ text alone beside a file chip", () => {
    expect(
      deriveThreadTitleSeed({
        text: "@dev [docs](https://example.org) [a.ts](src/a.ts)",
        attachments: [],
      }),
    ).toBe("@dev [docs](https://example.org) a.ts");
  });

  it("falls back to New thread", () => {
    expect(deriveThreadTitleSeed({ text: "", attachments: [] })).toBe("New thread");
  });

  it("applies the shared title truncation", () => {
    expect(
      deriveThreadTitleSeed({
        text: "x".repeat(60),
        attachments: [],
      }),
    ).toBe(`${"x".repeat(50)}...`);
  });
});

describe("model mention titles", () => {
  it("uses slugs while preserving surrounding punctuation", () => {
    expect(
      deriveThreadTitleSeed({
        text: "Delegate to model:codex/gpt-6.1-sol and report back",
        attachments: [],
      }),
    ).toBe("Delegate to gpt-6.1-sol and report back");
    expect(
      deriveThreadTitleSeed({
        text: "model:opencode/anthropic/opus, then model:codex/gpt-5.4.",
        attachments: [],
      }),
    ).toBe("anthropic/opus, then gpt-5.4.");
  });

  it("keeps literal model text inside fenced code blocks untouched", () => {
    expect(
      deriveThreadTitleSeed({
        text: "```\nmodel:codex/gpt-5.4\n```",
        attachments: [],
      }),
    ).toBe("``` model:codex/gpt-5.4 ```");
  });
});
