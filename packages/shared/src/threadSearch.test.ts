import { expect, it } from "vite-plus/test";
import {
  compareThreadSearchOrder,
  findThreadSearchOccurrences,
  focusThreadSearchSnippet,
  makeThreadSearchContextMatcher,
  makeThreadSearchTitleStrength,
  splitThreadSearchExcerpt,
  threadSearchExcerpt,
} from "./threadSearch.ts";

it("matches single words inside names and words in any order, but keeps punctuation literal", () => {
  const title = "Próject 45: Resumé";
  expect(makeThreadSearchContextMatcher("  ")(title)).toBe(false);
  expect(makeThreadSearchContextMatcher("OJEC")(title)).toBe(true);
  expect(makeThreadSearchContextMatcher("resume")(title)).toBe(true);
  expect(makeThreadSearchContextMatcher("resume!")(title)).toBe(false);
  expect(makeThreadSearchContextMatcher("res\tpro")(title)).toBe(true);
  expect(makeThreadSearchContextMatcher("res. pro")(title)).toBe(false);
  expect(makeThreadSearchContextMatcher("45: re")(title)).toBe(true);
});

it("counts distinct folded title words, with prefixes for terms of three or more letters", () => {
  const titleStrength = makeThreadSearchTitleStrength("FIND black hole prompt prompt");
  expect(titleStrength("Find the Prompt for Orbitlab")).toBe(2);
  expect(titleStrength("Build a Black Hole Simulation")).toBe(2);
  expect(titleStrength("Only prómpting and prompt")).toBe(1);
  expect(titleStrength("Black Hole Prompt Finder")).toBe(4);
  expect(titleStrength("Find black hole prompt prompt today")).toBe(5);
  expect(makeThreadSearchTitleStrength("a prompt")("An introduction to prompting")).toBe(1);
  expect(makeThreadSearchTitleStrength("prompt")("A prompt")).toBe(0);
});

it("orders about chats, title strength, keyword hits and semantic hits before recency", () => {
  const results = [
    { title: "AI Garden Log megathread", matchStrength: 0, activityAt: "2026-12-02" },
    { title: "Kitchen megathread", matchStrength: 1, activityAt: "2026-12-02" },
    { title: "Build a Black Hole Simulation", matchStrength: 3, activityAt: "2026-11-24" },
    { title: "Find the Prompt for Orbitlab", matchStrength: 3, activityAt: "2026-11-25" },
    { title: "Benchmark Notes", about: true, matchStrength: 1, activityAt: "2026-11-24" },
  ];
  expect(results.sort(compareThreadSearchOrder).map(({ title }) => title)).toEqual([
    "Benchmark Notes",
    "Find the Prompt for Orbitlab",
    "Build a Black Hole Simulation",
    "Kitchen megathread",
    "AI Garden Log megathread",
  ]);
});

it("orders hits whose words say little by how close they are, then by recency", () => {
  const results = [
    { title: "One word missing", matchStrength: 0, closeness: -1, activityAt: "2026-12-05" },
    { title: "Scattered", matchStrength: 0, closeness: 0, activityAt: "2026-12-04" },
    { title: "Older", matchStrength: 0, closeness: 40, activityAt: "2026-12-01" },
    { title: "Newer", matchStrength: 0, closeness: 40, activityAt: "2026-12-02" },
    { title: "Closest", matchStrength: 0, closeness: 45, activityAt: "2026-11-01" },
    { title: "Words", matchStrength: 1, activityAt: "2026-10-01" },
  ];
  expect(results.sort(compareThreadSearchOrder).map(({ title }) => title)).toEqual([
    "Words",
    "Closest",
    "Newer",
    "Older",
    "Scattered",
    "One word missing",
  ]);
});

it("highlights accented title words with original UTF-16 ranges", () => {
  const text = "😀 Café and Cafe\u0301";
  expect(splitThreadSearchExcerpt(text, "CAFE").filter((part) => part.highlighted)).toEqual([
    { text: "Café", highlighted: true, start: text.indexOf("Café") },
    { text: "Cafe\u0301", highlighted: true, start: text.indexOf("Cafe\u0301") },
  ]);
  expect(focusThreadSearchSnippet(`${"context ".repeat(10)}Café`, "cafe")).toMatch(/^….*Café$/);
});

it("highlights reordered words, file fragments and a corrected title word", () => {
  const highlighted = (text: string, query: string, correction?: string) =>
    splitThreadSearchExcerpt(text, query, correction)
      .filter((part) => part.highlighted)
      .map((part) => part.text);
  expect(highlighted("Retry the Network connection", "network retry")).toEqual([
    "Retry",
    "Network",
  ]);
  expect(highlighted("Open src/sidebar.tsx", "sidebar.ts")).toEqual(["sidebar.ts"]);
  expect(highlighted("This is the printer in the hall", "where is the printer")).toEqual([
    "printer",
  ]);
  expect(highlighted("Play The Who", "the who")).toEqual(["The Who"]);
  expect(highlighted("Resolve database retries", "retreis database", "retries")).toEqual([
    "database",
    "retries",
  ]);
});

it("finds non-overlapping occurrences without invalidating Unicode offsets", () => {
  expect(findThreadSearchOccurrences("Deploy the Deployment", "deploy")).toEqual([0, 11]);
  expect(findThreadSearchOccurrences("aaaa", "aa")).toEqual([0, 2]);
  expect(findThreadSearchOccurrences("İİİ needle", "needle")).toEqual([4]);
});

it("matches both Greek sigma forms without changing source offsets", () => {
  expect(findThreadSearchOccurrences("ΟΣ ος οσ", "Σ")).toEqual([1, 4, 7]);
  expect(findThreadSearchOccurrences("ΟΣ ος οσ", "ς")).toEqual([1, 4, 7]);
  expect(findThreadSearchOccurrences("İ ΟΣ", "Σ")).toEqual([3]);
});

it("brings a match that sits deep in a snippet into view for a one-line row", () => {
  const snippet =
    "Waiting on the Mac build; a subagent is adding blocking-stack capture to the stall journal.";
  expect(focusThreadSearchSnippet(snippet, "Stall journal")).toBe("…capture to the stall journal.");
  // A match near the start needs no cut.
  expect(focusThreadSearchSnippet("The stall journal records each freeze", "stall journal")).toBe(
    "The stall journal records each freeze",
  );
  // The whole phrase is absent: the longest word that does appear is used.
  expect(
    focusThreadSearchSnippet(`${"word ".repeat(10)}the journal is rotated`, "stall journal"),
  ).toBe("…word word the journal is rotated");
  // A meaning match has no words to centre on.
  expect(focusThreadSearchSnippet("The tool ran for the whole list", "list", 6)).toBe("…list");
  expect(focusThreadSearchSnippet(snippet, "freeze log")).toBe(snippet);
  expect(focusThreadSearchSnippet(snippet, "  ")).toBe(snippet);
  // No word boundary before the match: cut by length, never through a surrogate pair.
  expect(focusThreadSearchSnippet(`${"😀".repeat(12)}needle`, "needle")).toBe(
    `…${"😀".repeat(9)}needle`,
  );
});

it("shows a snippet without Markdown's marks", () => {
  const snippet = "## Result The **index** lives in `src/index.ts` and matches `**/*.md` files.";
  expect(focusThreadSearchSnippet(snippet, "result")).toBe(
    "Result The index lives in src/index.ts and matches **/*.md files.",
  );
  // The place of the match counts without the marks.
  expect(focusThreadSearchSnippet("`a` `b` **c** `d` `e` found", "found")).toBe("a b c d e found");
  // Someone who looks for the marks sees them.
  expect(focusThreadSearchSnippet(snippet, "`src")).toContain("`src/index.ts`");
});

it("keeps literal marks inside code in a search result", () => {
  expect(focusThreadSearchSnippet("**Use** `src/**` and `lib/**`", "use")).toBe(
    "Use src/** and lib/**",
  );
  expect(focusThreadSearchSnippet("Run `echo # note` then **stop**", "note")).toBe(
    "Run echo # note then stop",
  );
});

it("keeps original UTF-16 offsets across repeated and alternating queries", () => {
  expect(findThreadSearchOccurrences("😀 Aς AΣ", "aσ")).toEqual([3, 6]);
  expect(findThreadSearchOccurrences("AΣ", "aσ")).toEqual([0]);
  expect(findThreadSearchOccurrences("AΣ", "Σ")).toEqual([1]);
  expect(findThreadSearchOccurrences("İ Aς", "aσ")).toEqual([2]);
});

it("explains a linked pull request and keeps both clues for a model and a message", () => {
  const name = { source: "user" as const, messageId: null, snippet: "Notes" };
  expect(threadSearchExcerpt(name, "notes")).toBeNull();
  expect(threadSearchExcerpt({ ...name, matchedPullRequest: "#83" }, "PR 83")).toEqual({
    label: "PR",
    text: "#83",
  });
  const model = { ...name, matchedModel: "muse-large" };
  expect(threadSearchExcerpt(model, "muse")).toEqual({ label: "Model:", text: "muse-large" });
  const message = { ...model, messageId: "hit", snippet: "The latest update to the orchard" };
  expect(threadSearchExcerpt(message, "muse orchard", true)?.text).toBe(
    "muse-large · …the orchard",
  );
});
