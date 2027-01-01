import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { serializeAssistantCitation } from "./assistantCitations.ts";
import { startCpuTimer } from "./testing/cpuTime.ts";
import { searchableMessageSegments } from "./threadFindText.ts";

it("excludes review attachments rendered as context chips", () => {
  const text = [
    "Before **review**",
    '<review_comment sectionId="turn:2" sectionTitle="Turn 2" filePath="hidden.ts" startIndex="3" endIndex="14" rangeLabel="L4">',
    "Keep **this literal** comment.",
    "```diff",
    "+ hidden patch content",
    "```",
    "</review_comment>",
    "After review",
  ].join("\n");
  expect(searchableMessageSegments({ role: "user", text, streaming: false })).toEqual([
    "Before review",
    " After review",
  ]);
});

it("keeps malformed review tags visible, matching the message renderer", () => {
  const text = "<review_comment>not a valid attachment</review_comment>";
  expect(searchableMessageSegments({ role: "user", text, streaming: false })).toEqual([text]);
});

it("excludes structured context chips without joining text across them", () => {
  expect(
    searchableMessageSegments({
      role: "user",
      streaming: false,
      text: "before[hidden label](t3-context://v1/terminal/terminal_1)after",
      context: { version: 1, records: [] },
    }),
  ).toEqual(["before", "after"]);
});

it("finds filenames and image names on their own, without the context IDs or hidden details", () => {
  expect(
    searchableMessageSegments({
      role: "user",
      streaming: false,
      text: "See [night-roster.csv](t3-context://v1/file/opaque-file)![gate.jpg](t3-context://v1/image/opaque-picture)now",
      context: { version: 1, records: [] },
    }),
  ).toEqual(["See ", "night-roster.csv", "gate.jpg", "now"]);
});

it("does not upgrade literal legacy tags in messages with structured context", () => {
  const text =
    "<terminal_context>\n- Terminal 1 line 12:\n  12 | visible output\n</terminal_context>";
  expect(
    searchableMessageSegments({
      role: "user",
      streaming: false,
      text,
      context: { version: 1, records: [] },
    })?.join("\n"),
  ).toContain("visible output");
  expect(searchableMessageSegments({ role: "user", streaming: false, text })).toEqual([]);
});

it("keeps context reference syntax inside code searchable", () => {
  expect(
    searchableMessageSegments({
      role: "user",
      streaming: false,
      text: "`[label](t3-context://v1/terminal/terminal_1)`",
    }),
  ).toEqual(["[label](t3-context://v1/terminal/terminal_1)"]);
});

it("excludes repeated legacy attachments containing literal context tags", () => {
  const context =
    "<terminal_context>\n- Terminal 1 line 12:\n  12 | <terminal_context>literal</terminal_context>\n</terminal_context>";
  expect(
    searchableMessageSegments({
      role: "user",
      streaming: false,
      text: `Fix this\n\n${context}\n\n${context}`,
    }),
  ).toEqual(["Fix this"]);
});

const assistantSegments = (text: string, cwd?: string) =>
  searchableMessageSegments({ role: "assistant", text, streaming: false }, cwd);

it("searches a long chat of plain replies without parsing thousands of Markdown trees", () => {
  const spent = startCpuTimer();
  let lines = 0;
  for (let i = 0; i < 2_000; i++) {
    lines += assistantSegments(
      `Checked ${i} files.\n The tests passed.\n\n Ready to review.`,
    )!.length;
  }
  expect(lines).toBe(6_000);
  expect(spent()).toBeLessThan(250);
});

it.each([
  "test file_io::read_data::case_42 ... ok",
  "task42\tfinished\tclean\t124 ms",
  "Dec 31 17:00:01 host compiler[42]: finished job in 124 ms",
])("searches pasted reports like %s without parsing Markdown for every row", (line) => {
  const report = Array.from({ length: 200 }, (_, i) => line.replace("42", String(i))).join("\n");
  const spent = startCpuTimer();
  let rows = 0;
  for (let i = 0; i < 250; i++) rows += assistantSegments(report)!.length;
  expect(rows).toBe(50_000);
  expect(spent()).toBeLessThan(250);
});

it("keeps intraword underscores while searching emphasized identifiers by their visible text", () => {
  expect(assistantSegments("test file_io::read_data ... ok")).toEqual([
    "test file_io::read_data ... ok",
  ]);
  expect(assistantSegments("_file_io_ and __read_data__")).toEqual(["file_io and read_data"]);
  expect(assistantSegments("(_word_)")).toEqual(["(word)"]);
});

it("distinguishes log labels from links, references and directives", () => {
  expect(assistantSegments("host tool[42]: ready")).toEqual(["host tool[42]: ready"]);
  expect(assistantSegments("host [42](target)")).toEqual(["host 42"]);
  expect(assistantSegments("host [42]\n\n  [42]: target")).toEqual(["host 42"]);
  expect(assistantSegments('Try :codex-followup[retry]{prompt="again"}')).toEqual(["Try retry"]);
});

it.each(["user", "assistant"] as const)(
  "keeps tabs in %s text while respecting indentation",
  (role) => {
    const segments = (text: string) => searchableMessageSegments({ role, text, streaming: false });
    expect(segments("one\t\tthree\nnext\trow")).toEqual(["one\t\tthree", " next\trow"]);
    expect(segments("  \tcommand\targ")).toEqual(["command\targ\n"]);
    expect(segments("1.\tfirst")).toEqual(["first"]);
  },
);

it.each(["assistant", "user"] as const)(
  "keeps %s line breaks, paragraphs and list markers distinct",
  (role) => {
    const segments = (text: string) => searchableMessageSegments({ role, text, streaming: false });
    expect(segments("  A test.  \r\n Next line.\r\n  \r  Last line.  ")).toEqual([
      "A test.",
      " Next line.",
      "Last line.",
    ]);
    expect(segments("1. First\n2. Second")).toEqual(["First", "Second"]);
    expect(segments("    code")).toEqual(["code\n"]);
  },
);

it("searches written locations and displayed labels without hidden link destinations", () => {
  expect(
    assistantSegments("[important description](/tmp/actual.ts). `/tmp/inline-example.ts:42`"),
  ).toEqual([
    { filePath: "/tmp/inline-example.ts:42", label: "inline-example.ts · L42" },
    "important description actual.ts. inline-example.ts · L42",
  ]);
  expect(assistantSegments("[label](src/main.ts#L3C2)", "/workspace/repo")).toEqual([
    "label main.ts · L3:C2",
  ]);
  expect(assistantSegments("`/tmp/a.ts:42-50` and [it](/tmp/b.ts#L3-L9)")).toEqual([
    { filePath: "/tmp/a.ts:42-50", label: "a.ts · L42–50" },
    "a.ts · L42–50 and it b.ts · L3–9",
  ]);
  expect(assistantSegments("[label](src/main.ts#L3C2)")).toEqual(["label"]);
  expect(
    assistantSegments(
      "[![a](https://example.com/a.png)](src/index.ts) [![b](https://example.com/b.png)](lib/index.ts)",
      "/workspace/repo",
    ),
  ).toEqual(["index.ts · repo/src index.ts · repo/lib"]);
});

it("includes the same parent suffixes for duplicate filenames as the renderer", () => {
  expect(
    assistantSegments(
      "[first](src/main.ts) and `/workspace/repo/tests/main.ts:2`",
      "/workspace/repo",
    ),
  ).toEqual([
    { filePath: "/workspace/repo/tests/main.ts:2", label: "main.ts · repo/tests · L2" },
    "first main.ts · repo/src and main.ts · repo/tests · L2",
  ]);
  expect(
    assistantSegments(
      "[first](src/main.ts) and `/workspace/repo/src/main.ts:2`",
      "/workspace/repo",
    ),
  ).toEqual([
    { filePath: "/workspace/repo/src/main.ts:2", label: "main.ts · L2" },
    "first main.ts and main.ts · L2",
  ]);
});

it("keeps fence paths literal and indexes file-chip labels in user messages", () => {
  expect(assistantSegments("```text\n/tmp/file.ts:42\n```")).toEqual(["/tmp/file.ts:42\n"]);
  expect(
    searchableMessageSegments({ role: "user", text: "`/tmp/file.ts:42`", streaming: false }),
  ).toEqual([{ filePath: "/tmp/file.ts:42", label: "file.ts · L42" }, "file.ts · L42"]);
});

it("indexes nested disclosure summaries and bodies in rendered order", () => {
  expect(
    assistantSegments(
      "<details><summary>Outer</summary><p>first</p><details><summary>Inner</summary><p>second</p></details></details>",
    ),
  ).toEqual(["Outer", "first", "Inner", "second"]);
});

it("keeps single line breaks in assistant replies, as rendered", () => {
  expect(assistantSegments("★ Insight ─────\nfirst line\nsecond line")).toEqual([
    "★ Insight ─────",
    " first line",
    " second line",
  ]);
  expect(assistantSegments("> DEEPSEEK 🔥\n> first line")).toEqual(["DEEPSEEK 🔥", " first line"]);
});

it("indexes skill labels in prose but leaves links and code literal", () => {
  expect(
    searchableMessageSegments(
      {
        role: "assistant",
        streaming: false,
        text: "Use $test-t3-app now.\n\n`$test-t3-app`\n\n[$test-t3-app](https://example.com)",
      },
      undefined,
      [{ name: "test-t3-app", displayName: "T3 App Testing" }],
    ),
  ).toEqual(["Use T3 App Testing now.", "$test-t3-app", "$test-t3-app"]);
});

it("indexes the citation chip label instead of its link text", () => {
  const citation = {
    version: 1 as const,
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread"),
    messageId: MessageId.make("message"),
    text: "cited   needle",
    start: 0,
    end: 14,
    prefix: "",
    suffix: "",
  };
  const text = `Please fix ${serializeAssistantCitation(citation)} thanks`;
  expect(searchableMessageSegments({ role: "user", text, streaming: false })).toEqual([
    "Please fix cited needle thanks",
  ]);
  const commented = serializeAssistantCitation({ ...citation, comment: "my note" });
  expect(searchableMessageSegments({ role: "user", text: commented, streaming: false })).toEqual([
    "my note",
  ]);
});

it("does not index the hidden marker of an alert written with CR-only line endings", () => {
  expect(
    searchableMessageSegments({ role: "assistant", text: "> [!NOTE]\r> hi", streaming: false }),
  ).toEqual(["hi"]);
});

it("projects carriage-return soft line breaks to a space outside code blocks", () => {
  // SSHCode always renders assistant line breaks, so a soft break splits the
  // segment here; what matters is that CR-only input behaves exactly like LF.
  expect(assistantSegments("First\rsecond")).toEqual(assistantSegments("First\nsecond"));
  expect(assistantSegments("```text\nFirst\rsecond\n```")).toEqual(["First\rsecond\n"]);
});

it("finds the words around a card written in a plain message", () => {
  const text = "hello\n::artifact-template\nworld";
  for (const role of ["user", "assistant"] as const) {
    expect(searchableMessageSegments({ role, text, streaming: false })).toEqual([
      "hello",
      "::artifact-template",
      "world",
    ]);
  }
});

it("indexes the earlier chips but leaves the unfinished location as written", () => {
  const text = "Read src/ready.ts:1 and src/draft.ts:2";
  expect(
    searchableMessageSegments({ role: "assistant", text, streaming: true }, "/sample"),
  ).toEqual([
    { filePath: "src/ready.ts:1", label: "ready.ts · L1" },
    "Read ready.ts · L1 and src/draft.ts:2",
  ]);
});

it("searches the words in terminal output without matching colour escapes", () => {
  expect(assistantSegments("~~~console\n\u001b[31mFA\u001b[0mIL\n~~~")).toEqual(["FAIL\n"]);
});
