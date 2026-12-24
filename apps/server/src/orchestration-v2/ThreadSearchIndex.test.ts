import { it, assert } from "@effect/vitest";
import { MessageId, ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import { openSearchIndex, type SearchDocument } from "./ThreadSearchIndex.ts";

const doc = (messageId: string, threadId: string, text: string): SearchDocument => ({
  messageId,
  threadId,
  text,
  source: "user",
  createdAt: "2026-10-27T00:00:00.000Z",
  updatedAt: "2026-10-27T00:00:00.000Z",
});
const threads = ["one", "two", "three"].map((threadId) => ({
  threadId,
  projectId: "project",
  title: `Chat ${threadId}`,
  archived: threadId === "three",
  activityAt: threadId === "two" ? "2026-10-27T02:00:00.000Z" : "2026-10-27T01:00:00.000Z",
}));

it.effect("ranks title phrases and distinct title words before message hits across pages", () =>
  Effect.gen(function* () {
    const index = yield* openSearchIndex(":memory:");
    yield* index.syncThreads(
      [
        { threadId: "mention", title: "SSHCode megathread", activityAt: "2026-12-02" },
        { threadId: "weak-title", title: "Prompt prompting prompt", activityAt: "2026-12-01" },
        { threadId: "wanted", title: "Find the Prompt for Bhbench", activityAt: "2026-11-25" },
        { threadId: "build", title: "Build a Black Hole Simulation", activityAt: "2026-11-24" },
        { threadId: "reordered", title: "Black Hole Prompt Finder", activityAt: "2026-11-23" },
        {
          threadId: "phrase",
          title: "Can we find black hole prompt details?",
          activityAt: "2026-11-22",
        },
      ].map(({ activityAt, ...chat }) => ({
        ...chat,
        projectId: "project",
        archived: false,
        activityAt: `${activityAt}T12:00:00.000Z`,
      })),
    );
    yield* index.upsert([
      {
        ...doc("mention", "mention", "We can find the black-hole prompt later"),
        source: "assistant",
      },
      doc("weak-title", "weak-title", "We can find the black-hole prompt later"),
    ]);
    const query = "find black hole prompt";
    const names = yield* index.names(query);
    const first = yield* index.keyword(query, 2);
    assert.isDefined(first.nextCursor);
    const second = yield* index.keyword(query, 2, first.nextCursor);
    assert.isUndefined(second.nextCursor);
    const { score, archived, updatedAt, threadId } = first.nextCursor!.names!;
    assert.deepEqual(
      yield* index.keyword(query, 2, { names: { score, archived, updatedAt, threadId } }),
      second,
    );
    assert.deepEqual(
      names.matches.map(({ threadId }) => threadId),
      ["phrase", "reordered"],
    );
    assert.deepEqual(
      [...first.matches, ...second.matches].map(({ threadId }) => threadId),
      ["phrase", "reordered", "weak-title", "mention"],
    );
  }).pipe(Effect.scoped),
);

it.effect("finds chats about BetterWright above newer passing mentions across pages", () =>
  Effect.gen(function* () {
    const index = yield* openSearchIndex(":memory:");
    const cases = [
      ["old-title", "Review and Fix BetterWright Issues", "2026-10-20T12:00:00.000Z"],
      ["prompt-parts", "Review Pi Prompt Parts Change", "2026-11-25T12:00:00.000Z"],
      ["chromium", "Update BetterChromium Security Fixes", "2026-11-01T12:00:00.000Z"],
      ["workspace-only", "Workspace check", "2026-10-19T12:00:00.000Z"],
      ["one-day", "Follow up", "2026-11-26T12:00:00.000Z"],
      ["nine-minutes", "Investigate formatting", "2026-11-27T11:51:00.000Z"],
      ["fifteen-minutes", "Review releases", "2026-11-27T11:45:00.000Z"],
    ];
    yield* index.syncThreads(
      cases.map(([threadId, title, activityAt]) => ({
        threadId: threadId!,
        projectId: "project",
        title: title!,
        archived: false,
        activityAt: activityAt!,
        context:
          threadId === "prompt-parts" || threadId === "workspace-only"
            ? ["https-github-com-betterwright-betterwright"]
            : [],
        firstUserMessageId: `${threadId}:opening`,
      })),
    );
    yield* index.upsert([
      doc("nine-minutes:mention", "nine-minutes", "A reference to BetterWright in passing."),
      doc(
        "prompt-parts:opening",
        "prompt-parts",
        "https://github.com/BetterWright/BetterWright/pull/23",
      ),
      doc("chromium:opening", "chromium", "Check the BetterWright release for this change."),
      doc("fifteen-minutes:mention", "fifteen-minutes", "BetterWright BetterWright BetterWright"),
      doc("one-day:mention", "one-day", "See BetterWright for an example."),
    ]);
    const first = yield* index.keyword("betterwright", 3);
    assert.deepEqual(
      first.matches.map((match) => match.threadId),
      ["prompt-parts", "chromium", "old-title"],
    );
    assert.equal(first.matches[0]?.messageId, "prompt-parts:opening");
    const second = yield* index.keyword("betterwright", 3, first.nextCursor);
    assert.deepEqual(
      second.matches.map((match) => match.threadId),
      ["nine-minutes", "fifteen-minutes", "one-day"],
    );
    const third = yield* index.keyword("betterwright", 3, second.nextCursor);
    assert.deepEqual(
      third.matches.map((match) => match.threadId),
      ["workspace-only"],
    );
    assert.isUndefined(third.nextCursor);
  }).pipe(Effect.scoped),
);

it.effect("ignores a workspace name most chats share when ranking chats about a term", () =>
  Effect.gen(function* () {
    const index = yield* openSearchIndex(":memory:");
    const scratch = Array.from({ length: 30 }, (_, i) => ({
      threadId: `scratch-${i}`,
      projectId: "project",
      title: `Scratch chat ${i}`,
      archived: false,
      activityAt: `2026-11-27T10:${String(i).padStart(2, "0")}:00.000Z`,
      context: ["No project", "scratch"],
      firstUserMessageId: null,
    }));
    yield* index.syncThreads([
      ...scratch,
      {
        threadId: "titled",
        projectId: "project",
        title: "Project cleanup",
        archived: false,
        activityAt: "2026-11-01T12:00:00.000Z",
        context: ["No project", "scratch"],
        firstUserMessageId: null,
      },
      {
        threadId: "mention",
        projectId: "project",
        title: "Follow up",
        archived: false,
        activityAt: "2026-11-20T12:00:00.000Z",
        context: ["No project", "scratch"],
        firstUserMessageId: null,
      },
    ]);
    yield* index.upsert([doc("mention:reply", "mention", "The project layout is fine.")]);
    const result = yield* index.keyword("project", 10);
    assert.deepEqual(
      result.matches.map((match) => match.threadId),
      ["titled", "mention"],
    );
    assert.deepEqual(
      result.matches.map((match) => match.about),
      [true, false],
    );
  }).pipe(Effect.scoped),
);

it.effect("finds an old posting for the most active chat despite a prolific older chat", () =>
  Effect.gen(function* () {
    const index = yield* openSearchIndex(":memory:");
    yield* index.syncThreads([
      { ...threads[0]!, activityAt: "2026-10-29T00:00:00.000Z" },
      ...threads.slice(1),
    ]);
    yield* index.upsert([
      doc("older", "one", "distinctivekeyword"),
      ...Array.from({ length: 1536 }, (_, index) =>
        doc(`newer-${index}`, "two", "distinctivekeyword"),
      ),
      doc("prefix", "three", "distinctivekeywords"),
    ]);
    const first = yield* index.keyword("distinctivekeyword", 1);
    assert.deepEqual(
      first.matches.map((hit) => hit.threadId),
      [ThreadId.make("one")],
    );
    assert.isDefined(first.nextCursor);
    const second = yield* index.keyword("distinctivekeyword", 50, first.nextCursor);
    assert.deepEqual(
      second.matches.map((hit) => hit.threadId),
      [ThreadId.make("two"), ThreadId.make("three")],
    );
    assert.isUndefined(second.nextCursor);
  }).pipe(Effect.scoped),
);

it.effect("retrieves a recent prefix before an old exact phrase across pages", () =>
  Effect.gen(function* () {
    const index = yield* openSearchIndex(":memory:");
    yield* index.syncThreads(threads);
    yield* index.upsert([
      doc("exact", "one", "red green blue"),
      ...Array.from({ length: 1536 }, (_, index) =>
        doc(`loose-${index}`, "two", "redesign greenhouse blueprint"),
      ),
    ]);
    const result = yield* index.keyword("red green blue", 1);
    assert.equal(result.matches[0]?.threadId, "two");
    const more = yield* index.keyword("red green blue", 1, result.nextCursor);
    assert.equal(more.matches[0]?.messageId, "exact");
  }).pipe(Effect.scoped),
);

it.effect("preserves one-edit corrections alongside literal message matches", () =>
  Effect.gen(function* () {
    const index = yield* openSearchIndex(":memory:");
    yield* index.syncThreads([{ ...threads[0]!, title: "Apply changes" }, threads[1]!]);
    yield* index.upsert([doc("literal", "two", "apple")]);
    assert.lengthOf((yield* index.names("apple")).matches, 0);
    const result = yield* index.keyword("apple");
    assert.equal(result.matches[0]?.messageId, "literal");
    assert.equal(result.matches[1]?.titleCorrection, "Apply");
  }).pipe(Effect.scoped),
);

it.effect(
  "finds all typed words across messages in an archived chat ahead of a partial title",
  () =>
    Effect.gen(function* () {
      const index = yield* openSearchIndex(":memory:");
      yield* index.syncThreads([
        { ...threads[0]!, title: "Blur Example notes" },
        { ...threads[1]!, title: "Unrelated" },
        { ...threads[2]!, title: "Build Prompt Based Image Redaction App" },
      ]);
      yield* index.upsert([
        doc("blur", "three", "Added blur to the redaction tool."),
        doc("host", "three", "Deployed to example.dev."),
        doc("partial", "two", "Discussing example and dev."),
      ]);
      const result = yield* index.keyword("blur example dev");
      assert.deepEqual(
        result.matches.map(({ threadId, literal, archived }) => [threadId, literal, archived]),
        [[ThreadId.make("three"), true, true]],
      );
      assert.equal(result.matches[0]?.messageId, "blur");
    }).pipe(Effect.scoped),
);

it.effect("keeps literal message hits ahead of title-only partial matches", () =>
  Effect.gen(function* () {
    const index = yield* openSearchIndex(":memory:");
    yield* index.syncThreads([
      { ...threads[0]!, title: "Blur Example notes", context: ["blur example dev"] },
      { ...threads[2]!, title: "Build Prompt Based Image Redaction App" },
    ]);
    yield* index.upsert([doc("host", "three", "Deployed to blur.example.dev.")]);
    const first = yield* index.keyword("blur example dev", 1);
    assert.equal(first.matches[0]?.threadId, "three");
    assert.equal(first.matches[0]?.literal, true);
    const second = yield* index.keyword("blur example dev", 1, first.nextCursor);
    assert.equal(second.matches[0]?.threadId, "one");
    assert.equal(second.matches[0]?.literal, false);
  }).pipe(Effect.scoped),
);

it.effect("returns every ranked chat when a page ends inside a window", () =>
  Effect.gen(function* () {
    const index = yield* openSearchIndex(":memory:");
    yield* index.syncThreads(threads);
    yield* index.upsert(
      threads.map(({ threadId }) => doc(threadId, threadId, "distinctivekeyword")),
    );
    const found = new Set<ThreadId>();
    let page = yield* index.keyword("distinctivekeyword", 1);
    for (let count = 0; count < 3; count++) {
      assert.lengthOf(page.matches, 1);
      found.add(page.matches[0]!.threadId);
      if (!page.nextCursor) break;
      page = yield* index.keyword("distinctivekeyword", 1, page.nextCursor);
    }
    assert.deepEqual(found, new Set(threads.map(({ threadId }) => ThreadId.make(threadId))));
    assert.isUndefined(page.nextCursor);
  }).pipe(Effect.scoped),
);

it.effect("continues title results without offering an empty message page", () =>
  Effect.gen(function* () {
    const index = yield* openSearchIndex(":memory:");
    yield* index.syncThreads(threads);
    const ids = [];
    let page = yield* index.keyword("chat", 1);
    for (let indexOfPage = 0; indexOfPage < threads.length; indexOfPage++) {
      ids.push(page.matches[0]?.threadId);
      assert.lengthOf(page.matches, 1);
      if (!page.nextCursor) break;
      page = yield* index.keyword("chat", 1, page.nextCursor);
    }
    assert.deepEqual(ids, [ThreadId.make("two"), ThreadId.make("one"), ThreadId.make("three")]);
    assert.isUndefined(page.nextCursor);
  }).pipe(Effect.scoped),
);

it.effect("finds phrases, unordered words, identifiers and paths, grouping by chat", () =>
  Effect.gen(function* () {
    const index = yield* openSearchIndex(":memory:");
    yield* index.syncThreads(threads);
    yield* index.upsert([
      doc("a", "one", "retry after a network connection failure"),
      doc("b", "two", "network retry handles failure"),
      doc("c", "three", "call satisfiesSemverRange in packages/shared/src/semver.ts for PR #1234"),
      doc("d", "three", "the satisfiesSemverRange helper"),
    ]);
    assert.equal((yield* index.keyword("network retry")).matches[0]?.threadId, "two");
    assert.lengthOf((yield* index.keyword("failure retry")).matches, 2);
    for (const query of [
      "satisfiesSemverRange",
      "SemverRange",
      "packages/shared/src/semver.ts",
      "shared/src/semver",
      "#1234",
    ]) {
      const result = yield* index.keyword(query);
      assert.lengthOf(result.matches, 1);
      assert.equal(result.matches[0]?.threadId, "three");
      assert.equal(result.matches[0]?.archived, true);
      assert.isNotNull(result.matches[0]?.messageId);
    }
    assert.lengthOf((yield* index.keyword('" OR * %')).matches, 0);
    yield* index.syncThreads(threads.slice(0, 2));
    assert.lengthOf((yield* index.keyword("satisfiesSemverRange")).matches, 0);
  }).pipe(Effect.scoped),
);

it.effect("finds named chats before message hits and explains model and spelling matches", () =>
  Effect.gen(function* () {
    const index = yield* openSearchIndex(":memory:");
    yield* index.syncThreads([
      {
        ...threads[0]!,
        title: "Archive resolver",
        model: "muse-wonder-full",
        harness: "Claude Code",
        activityAt: "2026-10-27T00:00:00.000Z",
      },
      {
        ...threads[1]!,
        title: "Archive resolver",
        model: "gpt-5.4",
        activityAt: "2026-10-28T00:00:00.000Z",
      },
      { ...threads[2]!, title: "Release notes" },
    ]);
    yield* index.upsert([doc("third", "three", "Archive resolver, archive resolver")]);

    const exact = yield* index.keyword("archive resolver");
    assert.deepEqual(
      exact.matches.map((match) => [match.threadId, match.messageId]),
      [
        [ThreadId.make("two"), null],
        [ThreadId.make("one"), null],
        [ThreadId.make("three"), MessageId.make("third")],
      ],
    );
    const model = yield* index.keyword("wonder resolver");
    assert.deepEqual(
      model.matches.map((match) => [match.threadId, match.matchedModel]),
      [["one", "muse-wonder-full"]],
    );
    const harness = yield* index.keyword("claude code wonder resolver");
    assert.equal(harness.matches[0]?.matchedHarness, "Claude Code");
    assert.equal(harness.matches[0]?.matchedModel, "muse-wonder-full");
    const typo = yield* index.keyword("resolver arhive");
    assert.equal(typo.matches[0]?.titleCorrection, "Archive");
    const transposed = yield* index.keyword("arhcive");
    assert.equal(transposed.matches[0]?.titleCorrection, "Archive");
    assert.lengthOf((yield* index.keyword("resolver unrelated")).matches, 0);

    // Metadata lives in memory and follows projected model changes without a cache migration.
    yield* index.syncThreads([{ ...threads[0]!, title: "Archive resolver", model: "claude-opus" }]);
    assert.lengthOf((yield* index.keyword("muse wonder")).matches, 0);
    assert.equal((yield* index.keyword("opus")).matches[0]?.matchedModel, "claude-opus");
  }).pipe(Effect.scoped),
);

it.effect("centers a noncontiguous query excerpt near the words deep in a message", () =>
  Effect.gen(function* () {
    const index = yield* openSearchIndex(":memory:");
    yield* index.syncThreads(threads);
    yield* index.upsert([
      doc(
        "message",
        "one",
        "Background. ".repeat(100) +
          "The retry of the network call succeeded. " +
          "Background. ".repeat(100),
      ),
    ]);
    const result = yield* index.keyword("network retry");
    assert.include(result.matches[0]?.snippet ?? "", "retry of the network");
    assert.isAtMost(result.matches[0]?.snippet.length ?? 0, 240);
  }).pipe(Effect.scoped),
);

it.effect("updates remove old text and survives deleting the disposable index", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "search-index-" });
    const filename = `${dir}/search-index-v1.sqlite`;
    const index = yield* openSearchIndex(filename);
    yield* index.syncThreads(threads);
    yield* index.upsert([doc("a", "one", "old text")]);
    yield* index.upsert([
      { ...doc("a", "one", "new text"), updatedAt: "2026-10-27T00:01:00.000Z" },
    ]);
    assert.lengthOf((yield* index.keyword("old")).matches, 0);
    assert.lengthOf((yield* index.keyword("new")).matches, 1);
    yield* fs.remove(filename);
    assert.equal(yield* index.count, 0);
    yield* index.syncThreads(threads);
    yield* index.upsert([doc("a", "one", "rebuilt contents")]);
    assert.lengthOf((yield* index.keyword("rebuilt")).matches, 1);
    yield* index.removeMessage("a");
    assert.equal(yield* index.count, 0);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("finds paraphrases and invalidates vectors on edits, title changes and deletion", () =>
  Effect.gen(function* () {
    const index = yield* openSearchIndex(":memory:");
    yield* index.syncThreads(threads);
    yield* index.upsert([
      doc("a", "one", "Save credentials in the system keychain"),
      doc("b", "two", "The garden needs water"),
    ]);
    const pending = yield* index.pending();
    yield* index.storeVectors(
      pending.map((row) => ({ ...row, vector: row.id.startsWith("a:") ? [1, 0] : [0, 1] })),
    );
    assert.lengthOf((yield* index.keyword("secure password storage")).matches, 0);
    assert.equal((yield* index.semantic([1, 0])).matches[0]?.messageId, "a");
    assert.deepEqual(yield* index.stats, { totalChunks: 2, embeddedChunks: 2 });
    yield* index.upsert([
      { ...doc("a", "one", "A completely different topic"), updatedAt: "2026-10-28T00:00:00.000Z" },
    ]);
    yield* index.storeVectors(
      pending.filter((row) => row.id.startsWith("a:")).map((row) => ({ ...row, vector: [1, 0] })),
    );
    assert.lengthOf((yield* index.semantic([1, 0])).matches, 0);
    yield* index.syncThreads(threads.map((t) => ({ ...t, title: `Renamed ${t.title}` })));
    assert.equal((yield* index.stats).embeddedChunks, 0);
    yield* index.removeMessage("a");
    assert.equal((yield* index.stats).totalChunks, 1);
  }).pipe(Effect.scoped),
);

it.effect("meaning search returns the chats that stand out, not a padded list", () =>
  Effect.gen(function* () {
    const index = yield* openSearchIndex(":memory:");
    const ids = Array.from({ length: 40 }, (_, i) => `chat-${String(i).padStart(2, "0")}`);
    yield* index.syncThreads(
      ids.map((threadId) => ({ threadId, projectId: "project", title: threadId, archived: false })),
    );
    yield* index.upsert(
      ids.flatMap((threadId, i) =>
        Array.from({ length: 6 }, (_, j) => doc(`${threadId}-${j}`, threadId, `note ${i} ${j}`)),
      ),
    );
    // Like a real library: every chunk scores in a narrow band; four chats are clearly closer.
    const close = new Map([
      ["chat-00-0", 0.9],
      ["chat-01-0", 0.88],
      ["chat-02-0", 0.86],
      ["chat-03-0", 0.84],
    ]);
    // Vectors are stored in the batches the embedder would use.
    let stored = 0;
    for (;;) {
      const pending = yield* index.pending();
      if (pending.length === 0) break;
      yield* index.storeVectors(
        pending.map((row, n) => {
          // A chunk id is its message id plus the chunk's offset.
          const score =
            close.get(row.id.slice(0, row.id.lastIndexOf(":"))) ??
            0.62 + (((stored + n) * 7) % 10) * 0.004;
          return { ...row, vector: [score, Math.sqrt(1 - score * score)] };
        }),
      );
      stored += pending.length;
    }
    assert.equal(stored, 240);
    assert.deepEqual(
      (yield* index.semantic([1, 0])).matches.map((match) => match.threadId),
      ["chat-00", "chat-01", "chat-02", "chat-03"],
    );
    assert.lengthOf((yield* index.semantic([0, 1])).matches, 0);
  }).pipe(Effect.scoped),
);

it.effect("returns no meaning-only hits when a small library has only weak matches", () =>
  Effect.gen(function* () {
    const index = yield* openSearchIndex(":memory:");
    yield* index.syncThreads(threads);
    yield* index.upsert(threads.map(({ threadId }) => doc(threadId, threadId, "some other topic")));
    const pending = yield* index.pending();
    yield* index.storeVectors(pending.map((row) => ({ ...row, vector: [0.72, 0.694] })));
    assert.lengthOf((yield* index.semantic([1, 0])).matches, 0);
  }).pipe(Effect.scoped),
);

it.effect("splits long messages with overlap and returns a bounded matching snippet", () =>
  Effect.gen(function* () {
    const index = yield* openSearchIndex(":memory:");
    yield* index.syncThreads(threads);
    yield* index.upsert([doc("a", "one", "x".repeat(1400) + " secret " + "y".repeat(2000))]);
    const pending = yield* index.pending();
    assert.equal(pending.length, 3);
    assert.equal(pending[0]?.text.slice(1320), pending[1]?.text.slice(0, 180));
    yield* index.storeVectors(pending.map((p, i) => ({ ...p, vector: i === 1 ? [1, 0] : [0, 1] })));
    const result = yield* index.semantic([1, 0]);
    assert.include(result.matches[0]?.snippet ?? "", "secret");
    assert.isAtMost(result.matches[0]?.snippet.length ?? 0, 240);
  }).pipe(Effect.scoped),
);

it.effect("a snippet names the message's chips instead of showing their links", () =>
  Effect.gen(function* () {
    const index = yield* openSearchIndex(":memory:");
    yield* index.syncThreads(threads);
    yield* index.upsert([
      doc(
        "a",
        "one",
        "Compare ![shot.png](t3-context://v1/image/shot) with [app.ts](t3-context://v1/mention/path). " +
          `Then read [Release plan](t3-context://v1/thread/plan), ${"and so on ".repeat(30)}`,
      ),
    ]);
    const result = yield* index.keyword("release plan");
    assert.match(
      result.matches[0]?.snippet ?? "",
      /^…app\.ts\. Then read Release plan, and so on /u,
    );
  }).pipe(Effect.scoped),
);

it.effect(
  "handles limit 0 cleanly and pages identical-timestamp tiers without drops or duplicates",
  () =>
    Effect.gen(function* () {
      const index = yield* openSearchIndex(":memory:");
      const sameTime = "2026-11-27T12:00:00.000Z";
      yield* index.syncThreads([
        {
          threadId: "about-b",
          projectId: "project",
          title: "Phoenix migration",
          archived: false,
          activityAt: sameTime,
          context: Array.from({ length: 40 }, (_, i) => `ctx-${i}-${"x".repeat(300)}`),
        },
        {
          threadId: "about-a",
          projectId: "project",
          title: "Phoenix rollout",
          archived: false,
          activityAt: sameTime,
        },
        {
          threadId: "mention-b",
          projectId: "project",
          title: "General",
          archived: false,
          activityAt: sameTime,
        },
        {
          threadId: "mention-a",
          projectId: "project",
          title: "Notes",
          archived: false,
          activityAt: sameTime,
        },
      ]);
      yield* index.upsert([
        doc("m-b", "mention-b", "Mentioned phoenix in passing"),
        doc("m-a", "mention-a", "Another phoenix mention"),
      ]);

      // limit 0 must return an empty page with no nextCursor instead of throwing.
      const zero = yield* index.keyword("phoenix", 0);
      assert.deepEqual(zero.matches, []);
      assert.isUndefined(zero.nextCursor);

      // Page size 1 walks both tiers in exact (about DESC, activityAt DESC, threadId ASC) order.
      const seen: string[] = [];
      let page = yield* index.keyword("phoenix", 1);
      for (let step = 0; step < 6; step++) {
        seen.push(...page.matches.map((m) => m.threadId));
        if (!page.nextCursor) break;
        page = yield* index.keyword("phoenix", 1, page.nextCursor);
      }
      assert.deepEqual(seen, ["about-a", "about-b", "mention-a", "mention-b"]);
      assert.isUndefined(page.nextCursor);
    }).pipe(Effect.scoped),
);

it.effect("keeps a real reply when an older index ranks its board note first", () =>
  Effect.gen(function* () {
    const index = yield* openSearchIndex(":memory:");
    yield* index.syncThreads(threads);
    yield* index.upsert([
      doc("team-board:old-note", "one", "quartzlark"),
      {
        ...doc("one:reply", "one", "A longer reply that mentions quartzlark once."),
        source: "assistant",
      },
      doc("team-board:only-note", "two", "quartzlark"),
    ]);
    const pending = yield* index.pending();
    yield* index.storeVectors(
      pending.map((chunk) => ({
        ...chunk,
        vector: chunk.id.startsWith("team-board:") ? [1, 0] : [0.9, 0.1],
      })),
    );
    assert.deepEqual(
      (yield* index.keyword("quartzlark")).matches.map(({ messageId }) => String(messageId)),
      ["one:reply"],
    );
    assert.deepEqual(
      (yield* index.semantic([1, 0])).matches.map(({ messageId }) => String(messageId)),
      ["one:reply"],
    );
  }).pipe(Effect.scoped),
);

it.effect("releases idle semantic vector cache after TTL and lazily reloads on next query", () =>
  Effect.gen(function* () {
    const released = yield* Deferred.make<void>();
    const index = yield* openSearchIndex(":memory:", {
      vectorIdleTtlMs: 20,
      onVectorsReleased: () => {
        Deferred.doneUnsafe(released, Exit.void);
      },
    });
    yield* index.syncThreads(threads);
    yield* index.upsert([doc("one:vec", "one", "semantic vector cache release")]);
    const pending = yield* index.pending();
    yield* index.storeVectors(pending.map((chunk) => ({ ...chunk, vector: [1, 0, 0] })));

    assert.equal(yield* index.cachedVectorCount, 0);
    const first = yield* index.semantic([1, 0, 0]);
    assert.deepEqual(
      first.matches.map(({ messageId }) => String(messageId)),
      ["one:vec"],
    );

    // Wait deterministically for the worker's idle TTL callback.
    yield* Deferred.await(released);
    assert.equal(yield* index.cachedVectorCount, 0);

    // Next semantic query transparently reloads vectors from SQLite.
    const second = yield* index.semantic([1, 0, 0]);
    assert.deepEqual(
      second.matches.map(({ messageId }) => String(messageId)),
      ["one:vec"],
    );
  }).pipe(Effect.scoped),
);
