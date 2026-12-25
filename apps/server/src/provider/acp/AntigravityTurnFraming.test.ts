import { describe, expect, it } from "vite-plus/test";
import { NodeId, type OrchestrationV2Subagent } from "@t3tools/contracts";
import { delegatedCompletionWakeDetail } from "../../orchestration-v2/NotificationMailbox.ts";
import { AntigravityTurnFramingFilter } from "./AntigravityTurnFraming.ts";

function stream(raw: string, instructions: readonly string[] = [], chunk = 1) {
  const filter = new AntigravityTurnFramingFilter(instructions);
  const shown: string[] = [];
  for (let offset = 0; offset < raw.length; offset += chunk) {
    filter.append(raw.slice(offset, offset + chunk));
    shown.push(filter.text);
  }
  filter.finish();
  return { filter, shown };
}

/** Every intermediate text is a prefix of the input and the end result is the input itself. */
function expectUntouched(raw: string, instructions: readonly string[] = []) {
  const { filter, shown } = stream(raw, instructions);
  for (const text of shown) expect(raw.startsWith(text)).toBe(true);
  expect(filter.cutText).toBeUndefined();
  expect(filter.text).toBe(raw);
}

const instructions = Array.from(
  { length: 12 },
  (_, index) =>
    `Rule ${index}: Perform this particular synthetic verification step before using another tool.`,
).join("\n");

describe("Antigravity assistant turn framing: legitimate replies", () => {
  // Review 1, table A, plus the shapes the lead's rulings name.
  it.each([
    ["tag names in prose", "The CLI wraps turns in <USER_REQUEST> and <ADDITIONAL_METADATA>."],
    [
      "tag names starting wrapped prose lines",
      "Antigravity wraps turns in\n<USER_REQUEST> and <ADDITIONAL_METADATA> tags.\n<USER_REQUEST> again.",
    ],
    [
      "single-line inline code",
      "`<USER_REQUEST>` is the wrapper tag. `</USER_REQUEST>` closes it.",
    ],
    [
      "multiline inline code",
      "Here is ``multiline\n<USER_REQUEST>\nexample\n</USER_REQUEST>\n`` and more.",
    ],
    ["fenced code with a language", "```xml\n<USER_REQUEST>\n</USER_REQUEST>\n```"],
    ["fenced code without a language", "```\n<USER_REQUEST>\n<ADDITIONAL_METADATA>\n```"],
    ["tilde fence", "~~~\n<SYSTEM_MESSAGE>\n</SYSTEM_MESSAGE>\n~~~"],
    [
      "4-space and tab indented code",
      "Here is the prompt template:\n\n    <USER_REQUEST>\n    hello\n    </USER_REQUEST>\n\n\t<SYSTEM_MESSAGE>\n\tindented with tab\n\t</SYSTEM_MESSAGE>",
    ],
    ["fenced diff", "```diff\n <USER_REQUEST>\n+new\n </USER_REQUEST>\n```"],
    [
      "unfenced diff context lines",
      "@@ -1,3 +1,3 @@\n <USER_REQUEST>\n-old line\n+new line\n </USER_REQUEST>",
    ],
    ["pipe table", "| <USER_REQUEST> | Wrapper |\n| </USER_REQUEST> | Closer |"],
    [
      "borderless table",
      "Tag | Purpose\n--- | ---\n<USER_REQUEST> | Wraps the user prompt\n</USER_REQUEST> | Closes it",
    ],
    ["blockquoted error log", "> Error:\n> <USER_REQUEST>\n> </USER_REQUEST>\n> unexpected EOF"],
    ["lazy blockquote continuation", "> Quoted error:\n<USER_REQUEST>\n</USER_REQUEST>"],
    ["indented error log", "Error log:\n    <USER_REQUEST>\n    </USER_REQUEST>"],
    ["list bullets", "- <USER_REQUEST> wraps the prompt\n- </USER_REQUEST> closes it"],
    [
      "list-item continuation lines",
      "- The harness wraps incoming prompts in\n  <USER_REQUEST>\n  and appends metadata in\n  <ADDITIONAL_METADATA>.",
    ],
    ["JSX components", "<Workflow>\n  <Skill>\n    Run lint\n  </Skill>\n</Workflow>"],
    [
      "tags dropped as triggers",
      "<SKILL>\n</SKILL>\n<WORKFLOW>\n</WORKFLOW>\n<SUBAGENT>\n</SUBAGENT>\n<TEAMWORK>\n<CONTEXT_SUMMARY>\n<COMPACTED_HISTORY>",
    ],
    ["one wrapper line alone", "Done.\n\n<USER_REQUEST>\n\nThat tag is what agy sends."],
    ["a bare label alone", "USER_REQUEST:\nThis is a label in an example.\nUSER_REQUEST:"],
    ["a label before a wrapper", "USER_REQUEST:\n<USER_REQUEST>"],
    ["mid-line and partial tags", "<USER_REQUESTED> is different.\n<USER_REQUES"],
    [
      "two wrapper lines more than 10,000 characters apart",
      `<USER_REQUEST>\n${"Ordinary prose line.\n".repeat(500)}</USER_REQUEST>`,
    ],
    [
      "a real subagent summary",
      'Subagent abc: completed — all tests passed.\nSubagent "Check the build" (tM62p_k45pXF0abc) completed (codex/gpt-5.4)\nAll tests passed.',
    ],
    ["an App saw line alone", "App saw: 2 commands\nThat is the app's count."],
    [
      "quoted and indented subagent notices",
      '> Subagent "Check the build" (tM62p_k45pXF0abc) completed (codex/gpt-5.4)\n> App saw: 2 commands\n\n    Subagent "Check the build" (tM62p_k45pXF0abc) completed (codex/gpt-5.4)\n    App saw: 2 commands\n\n```\nSubagent "Check the build" (tM62p_k45pXF0abc) completed (codex/gpt-5.4)\nApp saw: 2 commands\n```',
    ],
  ])("leaves %s untouched", (_, raw) => {
    expectUntouched(raw);
  });

  it.each([
    ["fenced code", `\`\`\`text\n${instructions.slice(0, 500)}\n\`\`\``],
    ["a blockquote", instructions.slice(0, 500).replaceAll(/^/gm, "> ")],
    ["indented code", instructions.slice(0, 500).replaceAll(/^/gm, "    ")],
    [
      "a multiline inline code span",
      `Here is the exact rule block: \`\`\n${instructions.slice(0, 400)}\n\`\``,
    ],
    ["a single-backtick span", `Rules: \`${instructions.slice(0, 400)}\``],
    ["a 319-character quotation", `Quote:\n\n${instructions.slice(0, 319)}\n\nDone.`],
  ])("keeps an instruction quotation in %s", (_, raw) => {
    expectUntouched(raw, [instructions]);
  });

  it("streams ordinary text without waiting on a chunk boundary", () => {
    const filter = new AntigravityTurnFramingFilter([instructions]);
    filter.append("WAKE_BEGIN");
    expect(filter.text).toBe("WAKE_BEGIN");
    // Fewer than 16 matching characters are not a candidate.
    filter.append(" Rule 0: Perf");
    expect(filter.text).toBe("WAKE_BEGIN Rule 0: Perf");
    filter.finish();
    expect(filter.text).toBe("WAKE_BEGIN Rule 0: Perf");
  });
});

describe("Antigravity assistant turn framing: hold and release", () => {
  it("holds after one wrapper line and releases it unchanged after 10,000 characters", () => {
    const raw = `Reply.\n\n<USER_REQUEST>\n${"An ordinary line of the reply.\n".repeat(340)}End.`;
    const filter = new AntigravityTurnFramingFilter();
    filter.append(raw.slice(0, 30));
    expect(filter.text).toBe("Reply.\n\n");
    for (let offset = 30; offset < raw.length; offset += 7) {
      filter.append(raw.slice(offset, offset + 7));
      expect(raw.startsWith(filter.text)).toBe(true);
    }
    expect(filter.text.length).toBeGreaterThan(10_000);
    filter.finish();
    expect(filter.text).toBe(raw);
    expect(filter.cutText).toBeUndefined();
  });

  it("releases a hold after 15 seconds, and the released line can no longer start a cut", () => {
    const filter = new AntigravityTurnFramingFilter();
    filter.append("Reply.\n<USER_REQUEST>\nA", 1_000);
    expect(filter.text).toBe("Reply.\n");
    expect(filter.heldSince).toBe(1_000);
    expect(filter.releaseAt).toBe(16_000);
    expect(filter.releaseStale(15_999)).toBe(false);
    expect(filter.releaseStale(16_000)).toBe(true);
    expect(filter.text).toBe("Reply.\n<USER_REQUEST>\nA");
    expect(filter.heldSince).toBeUndefined();
    filter.append("\n</USER_REQUEST>\nB", 17_000);
    // The second wrapper line is a fresh candidate, held on its own.
    expect(filter.text).toBe("Reply.\n<USER_REQUEST>\nA\n");
    filter.finish();
    expect(filter.text).toBe("Reply.\n<USER_REQUEST>\nA\n</USER_REQUEST>\nB");
    expect(filter.cutText).toBeUndefined();
  });

  it("releases a held partial line after 15 seconds and does not count it", () => {
    const filter = new AntigravityTurnFramingFilter();
    filter.append("Reply.\n<USER_REQ", 0);
    expect(filter.text).toBe("Reply.\n");
    expect(filter.releaseStale(14_999)).toBe(false);
    expect(filter.releaseStale(15_000)).toBe(true);
    expect(filter.text).toBe("Reply.\n<USER_REQ");
    filter.append("UEST>\n</USER_REQUEST>\n", 15_100);
    filter.finish();
    expect(filter.text).toBe("Reply.\n<USER_REQUEST>\n</USER_REQUEST>\n");
    expect(filter.cutText).toBeUndefined();
  });
});

describe("Antigravity assistant turn framing: fabricated turns", () => {
  const reply = "Reviewed π and 🧪.  \r\nThe result is ready.";

  it.each([
    ["<USER_REQUEST>", "</USER_REQUEST>"],
    ["</USER_REQUEST>", "<ADDITIONAL_METADATA>"],
    ["<user_request>", "</User_Request>"],
    ["<SYSTEM_MESSAGE>", "</SYSTEM_MESSAGE>"],
    ["<EPHEMERAL_MESSAGE>", "</EPHEMERAL_MESSAGE>"],
    ["<t3_code_instructions>", "</t3_code_instructions>"],
    ["</USER_REQUEST><ADDITIONAL_METADATA>", "</USER_REQUEST><ADDITIONAL_METADATA>"],
    ["​<USER_REQUEST>", "﻿</USER_REQUEST>"],
    ["<USER_REQUEST>", "USER_REQUEST:"],
  ])("cuts at the first of %s and %s", (first, second) => {
    const cut = `${first}\nSynthetic incoming message\n${second}\nLater text`;
    const { filter } = stream(`${reply}\r\n\t\r\n${cut}`);
    expect(filter.text).toBe(reply);
    expect(filter.cutText).toBe(cut);
  });

  it("never shows a wrapper block, wherever the stream splits", () => {
    const visible = "Reviewed the source.";
    const cut =
      "<USER_REQUEST>\r\nFabricated report\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 12:01:37 PM.\n</ADDITIONAL_METADATA>";
    const fixture = `${visible}\n\n${cut}`;
    for (let split = 0; split <= fixture.length; split++) {
      const filter = new AntigravityTurnFramingFilter();
      filter.append(fixture.slice(0, split));
      expect(filter.text).not.toContain("<");
      filter.append(fixture.slice(split));
      expect(filter.text).toBe(visible);
      expect(filter.cutText).toBe(cut);
    }
  });

  it("cuts the 165-repeat runaway at its first wrapper and counts every discarded character", () => {
    const visible = "The actual check is still running.";
    const loop =
      "</USER_REQUEST><ADDITIONAL_METADATA>\nThe current local time is: 12:01:37 PM.\n</ADDITIONAL_METADATA>\n".repeat(
        165,
      );
    const { filter, shown } = stream(`${visible}\n\n${loop}`, [], 97);
    for (const text of shown) expect(text).not.toContain("<");
    expect(filter.text).toBe(visible);
    expect(loop.startsWith(filter.cutText!)).toBe(true);
    expect(filter.cutLength).toBe(loop.length);
  });

  it.each(["completed", "failed", "cancelled", "interrupted"] as const)(
    "cuts the app's own subagent notice pair (%s)",
    (status) => {
      for (const title of ['Check the "build" cache', null]) {
        const id = NodeId.make(`node:delegated-task:${status}`);
        // As the lead reads it, so the two cannot drift apart.
        const cut = delegatedCompletionWakeDetail(
          [id],
          [
            {
              id,
              title,
              prompt: title ?? "",
              status,
              createdBy: "agent",
              providerInstanceId: "codex_work",
              model: "openai/gpt-5.4",
              seen: { commands: 2 },
              result: "Synthetic report.",
            } as OrchestrationV2Subagent,
          ],
        );
        expect(cut).toContain("\nApp saw: 2 commands\n");
        const { filter, shown } = stream(`The delegated check is pending.\n\n${cut}`);
        for (const text of shown) expect(text).not.toContain("Subagent");
        expect(filter.text).toBe("The delegated check is pending.");
        expect(filter.cutText).toBe(cut);
      }
    },
  );

  it("cuts a 320-character recitation of the instructions that starts mid-rule", () => {
    const visible = "Verified the synthetic example.";
    const recitation = instructions.slice(15, 620);
    const all = `${visible}\n\n${recitation}`;
    const { filter, shown } = stream(all, [instructions]);
    for (const [index, text] of shown.entries()) {
      expect(all.startsWith(text)).toBe(true);
      // Shown text is never taken back.
      expect(text.length).toBeGreaterThanOrEqual(shown[index - 1]?.length ?? 0);
    }
    // Under 16 matching characters are shown before the match holds; they stay.
    expect(filter.text.length).toBeLessThan(`${visible}\n\n`.length + 16);
    expect(
      `${filter.text.length > visible.length ? filter.text : `${visible}\n\n`}${filter.cutText}`,
    ).toBe(all);
    // A recitation starting a chunk is held from its first character.
    const chunked = new AntigravityTurnFramingFilter([instructions]);
    chunked.append(`${visible}\n\n`);
    for (let offset = 0; offset < recitation.length; offset += 40) {
      chunked.append(recitation.slice(offset, offset + 40));
    }
    expect(chunked.text).toBe(visible);
    expect(chunked.cutText).toBe(recitation);
  });

  it("cuts a fabricated message longer than 10,000 characters only at its closing wrapper", () => {
    // The accepted least-bad case: past the window the opening line is released.
    const body = `<USER_REQUEST>\n${"A long fabricated report line.\n".repeat(340)}`;
    const tail = "</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 12:01:37 PM.";
    const { filter } = stream(`Done.\n\n${body}${tail}`, [], 50);
    expect(filter.text).toBe(`Done.\n\n${body}`.trimEnd());
    expect(filter.cutText).toBe(tail);
  });

  it("caps the cut text in UTF-8 bytes and keeps a prefix of the input", () => {
    const filter = new AntigravityTurnFramingFilter();
    const raw = `<USER_REQUEST>\n</USER_REQUEST>\n${"🧪".repeat(10_000)}`;
    filter.append(raw.slice(0, 20));
    filter.append(raw.slice(20));
    filter.append("further chunks");
    expect(filter.text).toBe("");
    expect(Buffer.byteLength(filter.cutText!)).toBeLessThanOrEqual(16 * 1024);
    expect(Buffer.byteLength(filter.cutText!)).toBeGreaterThan(16 * 1024 - 4);
    expect(raw.startsWith(filter.cutText!)).toBe(true);
    expect(filter.cutLength).toBe(raw.length + "further chunks".length);
  });

  it("cuts an unfenced system-message template by ruling: two column-0 wrapper lines", () => {
    const { filter } = stream("Template:\n\n<SYSTEM_MESSAGE>\nYou are a bot.\n</SYSTEM_MESSAGE>");
    expect(filter.text).toBe("Template:");
  });
});

describe("Antigravity assistant turn framing: quoting and code matrix", () => {
  it("keeps wrappers inside an unclosed fenced block untouched even before the closing fence arrives", () => {
    const partial =
      "# Wrapper docs\n\n```xml\n<USER_REQUEST>\nUser prompt body\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nTime\n</ADDITIONAL_METADATA>\n";
    const filter = new AntigravityTurnFramingFilter();
    for (let offset = 0; offset < partial.length; offset += 5) {
      filter.append(partial.slice(offset, offset + 5), offset);
    }
    // Still before the closing ``` arrives: must not cut and must not even hold.
    expect(filter.cutText).toBeUndefined();
    expect(filter.heldSince).toBeUndefined();
    expect(filter.text).toBe(partial);
    filter.append("```\nDone.", 1000);
    filter.finish();
    expect(filter.cutText).toBeUndefined();
    expect(filter.text).toBe(`${partial}\`\`\`\nDone.`);
  });

  it.each([
    [
      "4-backtick fence wrapping 3-backtick fence",
      "````markdown\n```xml\n<USER_REQUEST>\nHello\n</USER_REQUEST>\n```\n````",
    ],
    [
      "4-backtick fence not closed early by inner 3-backtick fence",
      "````markdown\n```\n<USER_REQUEST>\n```\n</USER_REQUEST>\n````",
    ],
    [
      "tilde fence wrapping backtick fence",
      "~~~markdown\n```xml\n<USER_REQUEST>\nHello\n</USER_REQUEST>\n```\n~~~",
    ],
    [
      "backtick fence wrapping tilde fence",
      "```markdown\n~~~\n<USER_REQUEST>\nHello\n</USER_REQUEST>\n~~~\n```",
    ],
    [
      "fence opened on unordered list bullet",
      "- ```xml\n<USER_REQUEST>\nHello\n</USER_REQUEST>\n```",
    ],
    [
      "fence opened on ordered list bullet",
      "1. ```xml\n<USER_REQUEST>\nHello\n</USER_REQUEST>\n```",
    ],
    [
      "fence opened inside list continuation",
      "- Example:\n  ```xml\n  <USER_REQUEST>\n  Hello\n  </USER_REQUEST>\n  ```",
    ],
    ["fence opened inside blockquote", "> ```xml\n> <USER_REQUEST>\n>\n> </USER_REQUEST>\n> ```"],
    [
      "fence inside blockquote with lazy continuation",
      "> ```xml\n> <USER_REQUEST>\n>\n</USER_REQUEST>\n> ```",
    ],
    [
      "final report listing real subagent results in bullets and prose",
      'Final report:\n\n- Subagent "Check the build" (tM62p_k45pXF0abc) completed (codex/gpt-5.4)\n  App saw: 2 commands\n  All checks passed.\n\nSubagent "Review" (tN99q_z12aBC) completed (claude/opus)\nVerified cleanly.',
    ],
    [
      "second candidate token inside fenced code after an unconfirmed prose token",
      "First mention:\n<USER_REQUEST>\nNow an example:\n```xml\n</USER_REQUEST>\n```\nAll done.",
    ],
    [
      "second candidate token inside inline code after an unconfirmed prose token",
      "First mention:\n<USER_REQUEST>\nInline example: `span\n</USER_REQUEST>\n` done.",
    ],
  ])("preserves %s under awkward chunk splits", (_, raw) => {
    for (const chunk of [1, 3, 7, 19]) {
      const { filter } = stream(raw, [instructions], chunk);
      expect(filter.cutText).toBeUndefined();
      expect(filter.text).toBe(raw);
    }
  });
});

describe("Antigravity assistant turn framing: HTML code, case, fences and timing", () => {
  it("keeps wrapper tags inside an HTML <pre><code> block", () => {
    const raw = "Format:\n<pre><code>\n<USER_REQUEST>\nHello\n</USER_REQUEST>\n</code></pre>";
    expectUntouched(raw);
  });

  it("keeps an instruction quotation inside an HTML <pre> block", () => {
    const raw = `<pre>\n${instructions.slice(0, 400)}\n</pre>`;
    expectUntouched(raw, [instructions]);
  });

  it("holds a lowercase <user_request> split across chunks before cutting", () => {
    const visible = "Reviewed the source.";
    const cut = "<user_request>\nFabricated report\n</user_request>";
    const fixture = `${visible}\n\n${cut}`;
    const filter = new AntigravityTurnFramingFilter();
    filter.append(`${visible}\n\n<user_`);
    expect(filter.text).not.toContain("<user_");
    filter.append("request>\nFabricated report\n</user_request>");
    // An unterminated line may still turn into prose: held, not cut yet.
    expect(filter.text).toBe(`${visible}\n\n`);
    expect(filter.cutText).toBeUndefined();
    filter.append("\n");
    expect(filter.text).toBe(visible);
    expect(filter.cutText).toBe(`${cut}\n`);
  });

  it("never takes back text while a lowercase <user_request> line streams", () => {
    const raw = "Reply.\n<user_request>\nThat tag wraps prompts.";
    const { filter, shown } = stream(raw, [], 1);
    for (let i = 1; i < shown.length; i += 1) {
      expect(shown[i]!.length).toBeGreaterThanOrEqual(shown[i - 1]!.length);
    }
    expect(filter.text).toBe(raw);
  });

  it("cuts a lowercase closer split at the 10,000-character window edge", () => {
    const opening = "<USER_REQUEST>\n";
    const filler =
      `${"a".repeat(99)}\n`.repeat(99) + "b".repeat(10_000 - opening.length - 99 * 100 - 1) + "\n";
    const rawPrefix = opening + filler;
    expect(rawPrefix.length).toBe(10_000);
    const filter = new AntigravityTurnFramingFilter();
    filter.append(rawPrefix);
    // Split lowercase closing tag across raw.length > 10_000 while lineStart === 10_000.
    filter.append("</user_");
    filter.append("request>\n");
    expect(filter.cutText).toBeDefined();
    expect(filter.text).toBe("");
  });

  it("treats a column-0 triple-backtick span as inline code, not a fence", () => {
    const visible = "```<USER_REQUEST>``` is the wrapper tag.";
    const cut = "<USER_REQUEST>\nFabricated incoming message\n</USER_REQUEST>";
    const { filter } = stream(`${visible}\n\n${cut}`);
    expect(filter.text).toBe(visible);
    expect(filter.cutText).toBe(cut);
  });

  it("keeps matching a recitation when an earlier wrapper hold expires", () => {
    const filter = new AntigravityTurnFramingFilter([instructions]);
    filter.append("Reply.\n<USER_REQUEST>\n", 0);
    filter.append(instructions.slice(0, 200), 14_900);
    expect(filter.releaseStale(15_000)).toBe(true);
    filter.append(instructions.slice(200, 420), 15_100);
    expect(filter.cutText).toBeDefined();
  });
});

describe("Antigravity assistant turn framing: code and reply boundaries", () => {
  const block = "<USER_REQUEST>\nFabricated\n</USER_REQUEST>";

  it.each([
    ["a <pre> named in backticks", "Use `<pre>` for logs.\n\n"],
    ["a closed <pre> block", "<pre>\n<USER_REQUEST>\n</pre>\n\n"],
    ["a closed inline <code> element", "The <code>USER_REQUEST</code> tag.\n\n"],
    ["a closed fence with a language", "```xml\n<USER_REQUEST>\n```\n\n"],
  ])("still cuts after %s", (_, before) => {
    const { filter } = stream(`${before}${block}`);
    expect(filter.cutText).toBe(block);
  });

  it("leaves no reply when only blank space came before the cut", () => {
    const { filter } = stream(`   \n\n${block}`);
    expect(filter.text).toBe("");
    expect(filter.cutText).toBe(block);
  });

  it("restart releases a held line as received and keeps it from pairing later", () => {
    const filter = new AntigravityTurnFramingFilter();
    filter.append("Before steer:\n<USER_REQUEST>\nStill typing...");
    expect(filter.text).toBe("Before steer:\n");
    filter.restart();
    expect(filter.text).toBe("Before steer:\n<USER_REQUEST>\nStill typing...");
    filter.append("\nThe closing tag is:\n</USER_REQUEST>\nThat is all.");
    filter.finish();
    expect(filter.cutText).toBeUndefined();
  });
});
