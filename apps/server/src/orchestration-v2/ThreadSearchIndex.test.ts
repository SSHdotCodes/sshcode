import { it, assert } from "@effect/vitest";
import { MessageId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as TestClock from "effect/testing/TestClock";
import { openSearchIndex, type SearchDocument, type SaidSearch } from "./ThreadSearchIndex.ts";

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

it.effect(
  "ranks a whole title word ahead of newer fragments on the first and following pages",
  () =>
    Effect.gen(function* () {
      const index = yield* openSearchIndex(":memory:");
      const titles = ["Headlamp prototype", "Lampshade sketch", "Desk lamp", "Lamp wiring", "Lamp"];
      yield* index.syncThreads(
        titles.map((title, i) => ({
          threadId: String(i),
          projectId: "project",
          title,
          archived: false,
          activityAt: `2026-10-2${9 - i}T12:00:00.000Z`,
        })),
      );
      const order = ["4", "2", "3", "0", "1"];
      assert.deepEqual(idsOf(yield* index.names("lamp")), order);
      const first = yield* index.keyword("lamp", 2);
      assert.deepEqual(idsOf(first), order.slice(0, 2));
      const more = yield* index.keyword("lamp", 4, first.nextCursor);
      assert.deepEqual(idsOf(more), order.slice(2));
      const { score, archived, updatedAt, threadId } = first.nextCursor!.names!;
      const legacy = yield* index.keyword("lamp", 4, {
        names: { score, archived, updatedAt, threadId },
      });
      assert.deepEqual(idsOf(legacy), order.slice(2));
    }).pipe(Effect.scoped),
);

it.effect("ranks title phrases and distinct title words before message hits across pages", () =>
  Effect.gen(function* () {
    const index = yield* openSearchIndex(":memory:");
    yield* index.syncThreads(
      [
        { threadId: "mention", title: "Kitchen megathread", activityAt: "2026-12-02" },
        { threadId: "weak-title", title: "Prompt prompting prompt", activityAt: "2026-12-01" },
        { threadId: "wanted", title: "Find the Prompt for Orbitlab", activityAt: "2026-11-25" },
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

it.effect("finds chats about SilverBridge above newer passing mentions across pages", () =>
  Effect.gen(function* () {
    const index = yield* openSearchIndex(":memory:");
    const cases = [
      ["old-title", "Review and Fix SilverBridge Issues", "2026-10-20T12:00:00.000Z"],
      ["prompt-parts", "Review Pi Prompt Layout Change", "2026-11-25T12:00:00.000Z"],
      ["chromium", "Update SilverChromium Security Fixes", "2026-11-01T12:00:00.000Z"],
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
            ? ["https-github-com-silverbridge-silverbridge"]
            : [],
        firstUserMessageId: `${threadId}:opening`,
      })),
    );
    yield* index.upsert([
      doc("nine-minutes:mention", "nine-minutes", "A reference to SilverBridge in passing."),
      doc(
        "prompt-parts:opening",
        "prompt-parts",
        "https://github.com/SilverBridge/SilverBridge/pull/23",
      ),
      doc("chromium:opening", "chromium", "Check the SilverBridge release for this change."),
      doc("fifteen-minutes:mention", "fifteen-minutes", "SilverBridge SilverBridge SilverBridge"),
      doc("one-day:mention", "one-day", "See SilverBridge for an example."),
    ]);
    const first = yield* index.keyword("silverbridge", 3);
    assert.deepEqual(
      first.matches.map((match) => match.threadId),
      ["prompt-parts", "chromium", "old-title"],
    );
    assert.equal(first.matches[0]?.messageId, "prompt-parts:opening");
    const second = yield* index.keyword("silverbridge", 3, first.nextCursor);
    assert.deepEqual(
      second.matches.map((match) => match.threadId),
      ["nine-minutes", "fifteen-minutes", "one-day"],
    );
    const third = yield* index.keyword("silverbridge", 3, second.nextCursor);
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

it.effect("ranks a corrected title word as it would the intended spelling", () =>
  Effect.gen(function* () {
    const index = yield* openSearchIndex(":memory:");
    yield* index.syncThreads([
      { ...threads[0]!, title: "Lantern" },
      { ...threads[1]!, firstUserMessageId: "opening" },
      { ...threads[2]!, title: "Lanternfish" },
    ]);
    yield* index.upsert([doc("opening", "two", "Bring a lantern")]);
    const intended = idsOf(yield* index.keyword("lantern"));
    assert.deepEqual(intended, ["one", "two", "three"]);
    assert.deepEqual(idsOf(yield* index.keyword("lantren")), intended);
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
        { ...threads[2]!, title: "Build Prompt Based Image Cropping App" },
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
      { ...threads[2]!, title: "Build Prompt Based Image Cropping App" },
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

it.effect("prefers a pasted path to the same words in a title or a shorter message", () =>
  Effect.gen(function* () {
    const index = yield* openSearchIndex(":memory:");
    yield* index.syncThreads([{ ...threads[1]!, title: "Src charts axis tsx" }, threads[0]!]);
    yield* index.upsert([
      doc("plain", "one", "src charts axis tsx"),
      doc("path", "one", "The change to src/charts/axis.tsx fixes the chart labels."),
    ]);
    const first = yield* index.keyword("src/charts/axis.tsx", 1);
    assert.equal(first.matches[0]?.messageId, "path");
    assert.isDefined(first.nextCursor);
    const next = yield* index.keyword("src/charts/axis.tsx", 1, first.nextCursor);
    assert.equal(next.matches[0]?.threadId, "two");
  }).pipe(Effect.scoped),
);

it.effect("finds the model and harness of an old archived chat after a full refresh", () =>
  Effect.gen(function* () {
    const index = yield* openSearchIndex(":memory:");
    const oldest = { ...threads[2]!, model: "fern-large", harness: "Workbench" };
    yield* index.syncThreads([
      ...Array.from({ length: 4_096 }, (_, i) => ({ ...threads[0]!, threadId: `recent-${i}` })),
      oldest,
    ]);
    assert.deepInclude((yield* index.keyword("workbench fern")).matches[0], {
      threadId: ThreadId.make(oldest.threadId),
      matchedModel: oldest.model,
      matchedHarness: oldest.harness,
      archived: true,
    });
  }).pipe(Effect.scoped),
);

it.effect("keeps model and harness matches after syncing thousands of chats", () =>
  Effect.gen(function* () {
    const index = yield* openSearchIndex(":memory:");
    const target = { ...threads[2]!, title: "Resolver", model: "qa-balanced", harness: "Fixture" };
    yield* index.patchThreads({ upsert: [target], remove: [] });
    const before = yield* index.keyword("fixture balanced resolver");
    assert.equal(before.matches[0]?.threadId, target.threadId);
    yield* index.syncThreads([
      ...Array.from({ length: 4_100 }, (_, i) => ({ ...threads[0]!, threadId: `chat-${i}` })),
      target,
    ]);
    assert.deepEqual(yield* index.keyword("fixture balanced resolver"), before);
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

it.effect("the excerpt shows a word found without its accents", () =>
  Effect.gen(function* () {
    const index = yield* openSearchIndex(":memory:");
    yield* index.syncThreads(threads);
    yield* index.upsert([
      doc(
        "message",
        "one",
        // The heart is two characters, one of which counts as an accent.
        `❤️ ${"Background. ".repeat(100)}Meet at the Café Größe. ${"Background. ".repeat(100)}`,
      ),
    ]);
    for (const query of ["cafe", "café", "meet cafe"])
      assert.include(
        (yield* index.keyword(query)).matches[0]?.snippet ?? "",
        "Meet at the Café Größe",
        query,
      );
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

it.effect("removes several messages at once, also ones it never held", () =>
  Effect.gen(function* () {
    const index = yield* openSearchIndex(":memory:");
    yield* index.syncThreads(threads);
    yield* index.upsert([
      doc("a", "one", "first needle"),
      doc("b", "one", "second needle"),
      doc("c", "two", "third needle"),
    ]);
    yield* index.removeMessages(["a", "never", "c"]);
    assert.deepEqual(
      (yield* index.keyword("needle")).matches.map((match) => String(match.messageId)),
      ["b"],
    );
  }).pipe(Effect.scoped),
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

it.effect("puts the closest meaning first, and lets a weaker one count where it stands out", () =>
  Effect.gen(function* () {
    const index = yield* openSearchIndex(":memory:");
    const day = (n: number) => `2026-12-${String(n).padStart(2, "0")}T12:00:00.000Z`;
    const scores = new Map([
      ["old", 0.8],
      ["new", 0.74],
      ["weaker", 0.7],
    ]);
    yield* index.syncThreads(
      ["rest", "old", "new", "weaker"].map((threadId, i) => ({
        threadId,
        projectId: "project",
        title: threadId,
        archived: false,
        activityAt: day(i + 1),
      })),
    );
    const find = Effect.gen(function* () {
      for (;;) {
        const pending = yield* index.pending();
        if (pending.length === 0) break;
        yield* index.storeVectors(
          pending.map((row, n) => {
            const score =
              scores.get(row.id.slice(0, row.id.lastIndexOf(":"))) ?? 0.4 + (n % 10) / 50;
            return { ...row, vector: [score, Math.sqrt(1 - score * score)] };
          }),
        );
      }
      return (yield* index.semantic([1, 0])).matches.map(({ threadId }) => String(threadId));
    });
    yield* index.upsert([...scores.keys()].map((id) => doc(id, id, `About ${id}`)));
    // Three pieces say nothing about what stands out.
    assert.deepEqual(yield* find, ["old", "new"]);
    yield* index.upsert(
      Array.from({ length: 400 }, (_, i) => doc(`rest-${i}`, "rest", `Something else ${i}`)),
    );
    assert.deepEqual(yield* find, ["old", "new", "weaker"]);
  }).pipe(Effect.scoped),
);

it.effect("a repeated weak match never becomes a standout as the library grows", () =>
  Effect.gen(function* () {
    const index = yield* openSearchIndex(":memory:");
    yield* index.syncThreads(threads);
    const question = "Did the scheduled build finish?";
    const repeated = [0.72, Math.sqrt(1 - 0.72 ** 2)];
    yield* index.upsert(
      Array.from({ length: 240 }, (_, i) =>
        doc(`build-${i}`, threads[i % threads.length]!.threadId, question),
      ),
    );
    for (;;) {
      const pending = yield* index.pending();
      if (pending.length === 0) break;
      yield* index.storeVectors(pending.map((row) => ({ ...row, vector: repeated })));
    }
    assert.isEmpty((yield* index.semantic([1, 0])).matches);
    assert.lengthOf((yield* index.semantic(repeated)).matches, 3);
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

it.effect("the message phase reuses the title scan once, while the same chats are visible", () =>
  Effect.gen(function* () {
    let scans = 0;
    const index = yield* openSearchIndex(":memory:", { onNameScan: () => scans++ });
    yield* index.syncThreads(threads);
    yield* index.upsert([doc("message", "two", "chat one")]);
    const names = yield* index.names("chat one");
    assert.deepEqual(idsOf(names), ["one"]);
    const combined = yield* index.keyword("chat one");
    assert.deepEqual(idsOf(combined), ["one", "two"]);
    assert.equal(scans, 1);
    // A second request must not inherit message hits from the first one.
    assert.deepEqual(yield* index.keyword("chat one"), combined);
    yield* index.names("chat one");
    yield* index.patchThreads({ remove: ["one"], upsert: [] });
    assert.deepEqual(idsOf(yield* index.keyword("chat one")), ["two"]);
    yield* index.names("chat two");
    assert.deepEqual(idsOf(yield* index.keyword("chat three")), ["three"]);
  }).pipe(Effect.scoped),
);

it.effect("scores lower priority matches only where they can change the result", () =>
  Effect.gen(function* () {
    const scans: number[] = [];
    const index = yield* openSearchIndex(":memory:", { onKeywordScan: (hits) => scans.push(hits) });
    yield* index.syncThreads(threads.map((t) => ({ ...t, firstUserMessageId: t.threadId })));
    yield* index.upsert([
      doc("one", "one", "violet lantern"),
      doc("prefix", "one", "violet lanterns"),
      doc("two", "two", "ultraviolet lantern"),
      doc("three", "three", "violet"),
      doc("later", "three", "lantern"),
    ]);
    const first = yield* index.keyword("violet lantern", 1);
    assert.deepEqual(idsOf(first), ["two"]);
    assert.isDefined(first.nextCursor);
    const next = yield* index.keyword("violet lantern", 2, first.nextCursor);
    assert.deepEqual(idsOf(next), ["one", "three"]);
    assert.equal(next.matches[0]?.messageId, "one");
    // One exact match and one fragment. Paging reuses the entire ranking.
    assert.deepEqual(scans, [2]);

    // A later exact match wins the excerpt, but the fragment in the opening still promotes it.
    yield* index.upsert([doc("exact", "two", "violet lantern")]);
    const again = yield* index.keyword("violet lantern", 1);
    assert.equal(again.matches[0]?.messageId, "exact");
    assert.isTrue(again.matches[0]?.about);
  }).pipe(Effect.scoped),
);

it.effect("later pages reuse the search only while the chats and scope still match", () =>
  Effect.gen(function* () {
    let scans = 0;
    const index = yield* openSearchIndex(":memory:", { onKeywordScan: () => scans++ });
    yield* index.syncThreads(threads);
    yield* index.upsert(threads.map(({ threadId }) => doc(threadId, threadId, "saffron")));
    const first = yield* index.keyword("saffron", 1);
    assert.equal(first.matches[0]?.threadId, "two");
    assert.isDefined(first.nextCursor);
    const next = () => index.keyword("saffron", 1, first.nextCursor);
    assert.equal((yield* next()).matches[0]?.threadId, "one");
    assert.equal(scans, 1);
    const restricted = yield* index.keyword("saffron", 1, first.nextCursor, undefined, [
      ThreadId.make("three"),
    ]);
    assert.equal(restricted.matches[0]?.threadId, "three");
    const elsewhere = yield* index.keyword(
      "saffron",
      1,
      first.nextCursor,
      ProjectId.make("elsewhere"),
    );
    assert.isEmpty(elsewhere.matches);
    assert.equal((yield* next()).matches[0]?.threadId, "one");
    yield* index.removeMessage("one");
    assert.equal((yield* next()).matches[0]?.threadId, "three");
    yield* index.upsert([doc("one", "one", "saffron")]);
    assert.equal((yield* next()).matches[0]?.threadId, "one");
    yield* index.updateActivity({ threadId: "one", activityAt: "2026-10-28T00:00:00.000Z" });
    assert.equal((yield* next()).matches[0]?.threadId, "three");
    yield* index.removeMessage("three");
    assert.isEmpty((yield* next()).matches);
  }).pipe(Effect.scoped),
);

it.effect("ranks the day remembered in a question in both title and message search", () =>
  Effect.gen(function* () {
    const noon = (day: string) =>
      DateTime.makeZonedUnsafe(`${day}T12:00:00Z`, {
        timeZone: DateTime.zoneMakeLocal(),
        adjustForTimeZone: true,
      });
    yield* TestClock.setTime(DateTime.toEpochMillis(noon("2027-01-04")));
    const index = yield* openSearchIndex(":memory:");
    const chats = ["2027-01-04", "2026-12-25", "2025-12-25"].map((date) => ({
      threadId: date,
      projectId: "project",
      title: "Shipment ledger",
      archived: false,
      activityAt: DateTime.formatIso(noon(date)),
    }));
    yield* index.syncThreads(chats);
    yield* index.upsert(chats.map(({ threadId }) => doc(threadId, threadId, "juniper")));
    for (const [day, expected] of [
      ["today", "2027-01-04"],
      ["Dec 25", "2026-12-25"],
      ["December 25, 2025", "2025-12-25"],
      ["2026-12-25", "2026-12-25"],
    ] as const) {
      const title = yield* index.names(`the chat from ${day} about shipment`);
      assert.equal(title.matches[0]?.threadId, ThreadId.make(expected), day);
      const message = yield* index.keyword(`conversation from ${day} on juniper`, 1);
      assert.equal(message.matches[0]?.threadId, ThreadId.make(expected), day);
    }
    assert.isEmpty((yield* index.keyword("the chat from Feb 30 about juniper", 2)).matches);
    assert.isEmpty((yield* index.keyword("2026-12-25-juniper.csv", 2)).matches);
    yield* index.upsert([doc("file", "2027-01-04", "Read 2026-12-25-juniper.csv")]);
    assert.equal((yield* index.keyword("2026-12-25-juniper.csv", 2)).matches[0]?.messageId, "file");
  }).pipe(Effect.scoped),
);

it.effect("short calendar searches and agent questions use the same day as the chat list", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-14T17:00:00.000Z"));
    const index = yield* openSearchIndex(":memory:");
    yield* index.syncThreads([
      { ...threads[0]!, activityAt: "2026-11-14T17:00:00.000Z" },
      { ...threads[2]!, activityAt: "2026-11-13T17:00:00.000Z" },
    ]);
    yield* index.upsert([doc("new", "one", "oatmeal"), doc("old", "three", "oatmeal")]);
    for (const query of [
      "Nov 13 oatmeal",
      "2026-11-13 oatmeal",
      "oatmeal on November 13, 2026",
      "the chat from yesterday about oatmeal",
    ]) {
      assert.deepEqual(idsOf(yield* index.keyword(query)), ["three", "one"], query);
      assert.deepEqual(idsOf(yield* said(index, query)), ["three", "one"], query);
    }
    assert.equal((yield* index.names("Nov 13 chat", 1)).matches[0]?.threadId, "three");
    assert.isEmpty((yield* said(index, "2026-11-13-oatmeal.csv")).matches);
    assert.isEmpty((yield* index.keyword("2026-11-31 oatmeal")).matches);
    assert.isEmpty((yield* index.keyword("error 13 oatmeal")).matches);
    yield* index.upsert([doc("year", "one", "Report for 2026")]);
    assert.isEmpty((yield* said(index, "Nov 13 2026")).matches);
  }).pipe(Effect.scoped),
);

it.effect("understands a topic with today or yesterday beside it, after the words themselves", () =>
  Effect.gen(function* () {
    const local = (date: string) =>
      DateTime.makeZonedUnsafe(`${date}T00:00:00Z`, {
        timeZone: DateTime.zoneMakeLocal(),
        adjustForTimeZone: true,
      });
    yield* TestClock.setTime(DateTime.toEpochMillis(local("2027-01-07")) + 3_600_000);
    const index = yield* openSearchIndex(":memory:");
    const dates = ["2027-01-07", "2027-01-06", "2027-01-05"];
    yield* index.syncThreads(
      dates.map((date) => ({
        threadId: date,
        projectId: "project",
        title: "Shuttle timetable",
        archived: false,
        activityAt: DateTime.formatIso(local(date)),
      })),
    );
    yield* index.upsert(dates.map((date) => doc(date, date, "Sparrow tracker")));
    const yesterdayFirst = ["2027-01-06", "2027-01-07", "2027-01-05"];
    assert.deepEqual(idsOf(yield* index.names("shuttle today")), dates);
    assert.deepEqual(idsOf(yield* index.names("yesterday shuttle")), yesterdayFirst);
    for (const query of ["sparrow yesterday", "Yesterday sparrow"]) {
      const first = yield* index.keyword(query, 1);
      const more = yield* index.keyword(query, 5, first.nextCursor);
      assert.deepEqual([...idsOf(first), ...idsOf(more)], yesterdayFirst, query);
      assert.deepEqual(idsOf(yield* said(index, query)), yesterdayFirst, query);
    }
    // A chat that says both words is the one meant.
    yield* index.upsert([doc("said", "2027-01-05", "The sparrow left yesterday")]);
    assert.deepEqual(idsOf(yield* index.keyword("sparrow yesterday")), ["2027-01-05"]);
    assert.deepEqual(idsOf(yield* index.keyword("yesterday")), ["2027-01-05"]);
  }).pipe(Effect.scoped),
);

it.effect(
  "prefers last week's chats across New Year without losing other pages or literal filenames",
  () =>
    Effect.gen(function* () {
      const local = (date: string) =>
        DateTime.makeZonedUnsafe(`${date}T00:00:00Z`, {
          timeZone: DateTime.zoneMakeLocal(),
          adjustForTimeZone: true,
        });
      yield* TestClock.setTime(DateTime.toEpochMillis(local("2027-01-07")));
      const index = yield* openSearchIndex(":memory:");
      const dates = ["2027-01-04", "2027-01-03", "2026-12-28", "2026-12-27"];
      yield* index.syncThreads(
        dates.map((date) => ({
          threadId: date,
          projectId: "project",
          title: "Shuttle timetable",
          archived: false,
          activityAt: DateTime.formatIso(local(date)),
        })),
      );
      yield* index.upsert(dates.map((date) => doc(date, date, "Sparrow tracker")));
      const order = ["2027-01-03", "2026-12-28", "2027-01-04", "2026-12-27"];
      assert.deepEqual(idsOf(yield* index.names("shuttle last week")), order);
      for (const query of [
        "last week sparrow",
        "sparrow from last week",
        "the chat from last week about sparrow",
      ]) {
        const first = yield* index.keyword(query, 1);
        assert.isDefined(first.nextCursor);
        const more = yield* index.keyword(query, 5, first.nextCursor);
        assert.deepEqual([...idsOf(first), ...idsOf(more)], order, query);
        assert.deepEqual(idsOf(yield* said(index, query)), order, query);
      }
      assert.isEmpty((yield* index.keyword("last week")).matches);
      assert.isEmpty((yield* index.keyword("last week-sparrow.csv")).matches);
    }).pipe(Effect.scoped),
);

it.effect("paging over midnight keeps the day or week the first page ranked", () =>
  Effect.gen(function* () {
    const local = (date: string) =>
      DateTime.makeZonedUnsafe(`${date}T00:00:00Z`, {
        timeZone: DateTime.zoneMakeLocal(),
        adjustForTimeZone: true,
      });
    const index = yield* openSearchIndex(":memory:");
    const dates = ["2026-12-31", "2026-12-30", "2026-12-27"];
    yield* index.syncThreads(
      dates.map((date) => ({
        threadId: date,
        projectId: "project",
        title: "Shuttle timetable",
        archived: false,
        activityAt: DateTime.formatIso(local(date)),
      })),
    );
    for (const [query, midnight, firstDay] of [
      ["shuttle yesterday", "2027-01-01", "2026-12-30"],
      ["shuttle from yesterday", "2027-01-01", "2026-12-30"],
      ["shuttle last week", "2027-01-04", "2026-12-27"],
    ] as const) {
      yield* TestClock.setTime(DateTime.toEpochMillis(local(midnight)) - 10_000);
      const first = yield* index.keyword(query, 1);
      assert.deepEqual(idsOf(first), [firstDay]);
      yield* TestClock.adjust("20 seconds");
      const more = yield* index.keyword(query, 5, first.nextCursor);
      assert.deepEqual(
        idsOf(more),
        dates.filter((date) => date !== firstDay),
        query,
      );
      assert.deepEqual(idsOf(yield* index.keyword(query, 1)), ["2026-12-31"], query);
    }
  }).pipe(Effect.scoped),
);

it.effect("a search that names yesterday keeps every chat across its pages", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-10-28T18:00:00.000Z"));
    const index = yield* openSearchIndex(":memory:");
    const chats = ["1", "2", "3", "4", "5"].map((threadId, i) => ({
      threadId,
      projectId: "project",
      title: `Chat ${threadId}`,
      archived: false,
      // Three chats of yesterday, then two older ones.
      activityAt: `2026-10-${i < 3 ? 27 : 25}T1${9 - i}:00:00.000Z`,
    }));
    yield* index.syncThreads(chats);
    yield* index.upsert(chats.map(({ threadId }) => doc(threadId, threadId, "saffron")));
    const pages = Effect.fn(function* (query: string) {
      const found: string[] = [];
      let page = yield* index.keyword(query, 1);
      while (true) {
        found.push(...page.matches.map((match) => match.threadId));
        if (!page.nextCursor || found.length > 5) return found;
        page = yield* index.keyword(query, 1, page.nextCursor);
      }
    });
    assert.deepEqual(yield* pages("the chat from yesterday about saffron"), [
      "1",
      "2",
      "3",
      "4",
      "5",
    ]);
    assert.deepEqual(yield* pages("saffron"), ["1", "2", "3", "4", "5"]);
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

const direction = (angle: number, size = 64) =>
  Array.from({ length: size }, (_, i) =>
    i === 0 ? Math.cos(angle) : i === 1 ? Math.sin(angle) : 0,
  );

it.effect("answers a search by words while the meanings are still loading", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const filename = `${yield* fs.makeTempDirectoryScoped()}/index.sqlite`;
    const index = yield* openSearchIndex(filename);
    yield* index.syncThreads(threads);
    const pieces = 4_500;
    for (let start = 0; start < pieces; start += 500)
      yield* index.upsert(
        Array.from({ length: 500 }, (_, i) =>
          doc(`piece-${start + i}`, "one", `piece${start + i}`),
        ),
      );
    while (true) {
      const pending = yield* index.pending(1_000);
      if (pending.length === 0) break;
      yield* index.storeVectors(
        pending.map((piece) => ({
          ...piece,
          vector: direction(piece.text === "piece7" ? 0 : Math.PI / 2),
        })),
      );
    }
    const order: string[] = [];
    const note = (name: string) => Effect.sync(() => order.push(name));
    const asked = yield* index
      .semantic(direction(0.1))
      .pipe(Effect.tap(note("meaning")), Effect.forkChild({ startImmediately: true }));
    yield* index.keyword("piece42").pipe(Effect.tap(note("words")));
    const meaning = yield* Fiber.join(asked);
    assert.deepEqual(order, ["words", "meaning"]);
    assert.equal(meaning.matches[0]?.messageId, "piece-7");
    assert.equal(yield* index.cachedVectorCount, pieces);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("forgets the meaning of edited and removed messages, keeping every other", () =>
  Effect.gen(function* () {
    const index = yield* openSearchIndex(":memory:");
    yield* index.syncThreads(threads);
    yield* index.upsert([
      doc("a", "one", "first"),
      doc("b", "two", "second"),
      doc("c", "three", "third"),
    ]);
    const angles: Record<string, number> = { first: 0, second: 0.02, third: 0.04, changed: 1.5 };
    const embedAll = Effect.gen(function* () {
      const pending = yield* index.pending(16);
      yield* index.storeVectors(
        pending.map((piece) => ({ ...piece, vector: direction(angles[piece.text] ?? 1.5) })),
      );
    });
    yield* embedAll;
    const hits = index
      .semantic(direction(0))
      .pipe(Effect.map(({ matches }) => matches.map(({ messageId }) => messageId).sort()));
    assert.deepEqual(
      yield* hits,
      ["a", "b", "c"].map((id) => MessageId.make(id)),
    );
    yield* index.removeMessage("a");
    assert.deepEqual(
      yield* hits,
      ["b", "c"].map((id) => MessageId.make(id)),
    );
    yield* index.upsert([{ ...doc("b", "two", "changed"), updatedAt: "2026-10-28T00:00:00.000Z" }]);
    assert.deepEqual(yield* hits, [MessageId.make("c")]);
    yield* embedAll;
    assert.deepEqual(yield* hits, [MessageId.make("c")]);
    assert.equal(yield* index.cachedVectorCount, 2);
  }).pipe(Effect.scoped),
);

it.effect("an old model refusal cannot skip an edit, a rename or a successful retry", () =>
  Effect.gen(function* () {
    const index = yield* openSearchIndex(":memory:");
    yield* index.syncThreads(threads);
    yield* index.upsert([doc("a", "one", "First draft")]);
    const draft = (yield* index.pending())[0]!;
    yield* index.upsert([doc("a", "one", "Revised draft")]);
    yield* index.skipVector(draft);
    const revised = (yield* index.pending())[0]!;
    assert.equal(revised?.text, "Revised draft");

    yield* index.patchThreads({ upsert: [{ ...threads[0]!, title: "Final" }], remove: [] });
    yield* index.skipVector(revised);
    const renamed = (yield* index.pending())[0]!;
    assert.equal(renamed?.title, "Final");

    yield* index.storeVectors([{ ...renamed, vector: [1, 0] }]);
    yield* index.skipVector(renamed);
    assert.equal((yield* index.semantic([1, 0])).matches[0]?.messageId, "a");
  }).pipe(Effect.scoped),
);

it.effect("gives the newest messages to the model first", () =>
  Effect.gen(function* () {
    const index = yield* openSearchIndex(":memory:");
    yield* index.syncThreads(threads);
    yield* index.upsert(Array.from({ length: 20 }, (_, i) => doc(`m${i}`, "one", `text ${i}`)));
    assert.deepEqual(
      (yield* index.pending(3)).map(({ text }) => text),
      ["text 19", "text 18", "text 17"],
    );
    const newest = (yield* index.pending(1))[0]!;
    assert.equal(newest.id, "m19:0");
    yield* index.skipVector(newest);
    assert.equal((yield* index.pending(1))[0]?.text, "text 18");
    assert.deepEqual(yield* index.stats, { totalChunks: 20, embeddedChunks: 1 });
  }).pipe(Effect.scoped),
);

const idsOf = (result: { readonly matches: ReadonlyArray<{ readonly threadId: ThreadId }> }) =>
  result.matches.map(({ threadId }) => String(threadId));
const library = (
  chats: Record<string, { readonly title: string; readonly day: number; readonly said: string[] }>,
) =>
  Effect.gen(function* () {
    const index = yield* openSearchIndex(":memory:");
    yield* index.syncThreads(
      Object.entries(chats).map(([threadId, { title, day }]) => ({
        threadId,
        projectId: "project",
        title,
        archived: false,
        activityAt: `2026-12-${String(day).padStart(2, "0")}T12:00:00.000Z`,
      })),
    );
    yield* index.upsert(
      Object.entries(chats).flatMap(([threadId, { said }]) =>
        said.map((text, i) => doc(`${threadId}:${i}`, threadId, text)),
      ),
    );
    return index;
  });
const talk = (count: number, ...said: string[]) => [
  ...Array.from({ length: count }, (_, i) => `Something else entirely, part ${i}`),
  ...said,
];

it.effect("withdrawn messages and titles do not turn a keyword hit into a passing mention", () =>
  Effect.gen(function* () {
    const index = yield* library({
      newer: { title: "Printing", day: 3, said: [...talk(98, "Zebra printer"), ""] },
      older: { title: "Labels", day: 1, said: ["Zebra printer"] },
    });
    const order = () => index.keyword("zebra").pipe(Effect.map(idsOf));
    const restored = doc("newer:99", "newer", "Another subject");
    const withdrawn = { ...restored, text: "", updatedAt: "2026-10-28T00:00:00.000Z" };
    assert.deepEqual(yield* order(), ["newer", "older"]);
    yield* index.upsert([restored]);
    assert.deepEqual(yield* order(), ["older", "newer"]);
    yield* index.upsert([withdrawn, withdrawn, restored]);
    assert.deepEqual(yield* order(), ["newer", "older"]);
    assert.equal(yield* index.count, 101);
    yield* index.removeMessage(withdrawn.messageId);
    yield* index.upsert([doc("other", "newer", "Fresh text")]);
    assert.deepEqual(yield* order(), ["older", "newer"]);
  }).pipe(Effect.scoped),
);

it.effect("finds the chat about the words above a large, newer one that mentions them", () =>
  Effect.gen(function* () {
    const index = yield* library({
      lead: {
        title: "Studio megathread",
        day: 24,
        said: talk(200, "The liveness check is done", "Next is the probe", "Zebra printer: later"),
      },
      pods: { title: "Pods restart", day: 3, said: talk(2, "The liveness probe hit the database") },
      spread: { title: "Restarts", day: 2, said: ["Is liveness on?", "Yes, the probe runs"] },
      labels: { title: "Parcel labels", day: 1, said: ["It prints on the Zebra printer"] },
    });
    assert.deepEqual(idsOf(yield* index.keyword("liveness probe")), ["pods", "spread", "lead"]);
    assert.deepEqual(idsOf(yield* index.keyword("zebra")), ["labels", "lead"]);
    // Paging keeps the same order.
    const first = yield* index.keyword("liveness probe", 1);
    const second = yield* index.keyword("liveness probe", 1, first.nextCursor);
    const third = yield* index.keyword("liveness probe", 1, second.nextCursor);
    assert.deepEqual([first, second, third].flatMap(idsOf), ["pods", "spread", "lead"]);
    // The count follows what is added and removed.
    yield* index.upsert(
      Array.from({ length: 200 }, (_, i) => doc(`labels:more${i}`, "labels", `More of part ${i}`)),
    );
    assert.deepEqual(idsOf(yield* index.keyword("zebra")), ["lead", "labels"]);
    for (let i = 0; i < 200; i++) yield* index.removeMessage(`labels:more${i}`);
    assert.deepEqual(idsOf(yield* index.keyword("zebra")), ["labels", "lead"]);
  }).pipe(Effect.scoped),
);

it.effect("a question needs only the words that say something, in the title or a message", () =>
  Effect.gen(function* () {
    const index = yield* library({
      labels: { title: "Parcel labels", day: 1, said: ["It prints on the Zebra printer"] },
      postgres: { title: "Move Postgres to 17", day: 2, said: ["About 20 seconds of downtime"] },
      who: { title: "Music", day: 3, said: ["Play something by The Who"] },
    });
    assert.deepEqual(idsOf(yield* index.keyword("which chat had the zebra printer")), ["labels"]);
    const mixed = yield* index.keyword("postgres downtime");
    assert.deepEqual(idsOf(mixed), ["postgres"]);
    assert.equal(mixed.matches[0]?.messageId, "postgres:0");
    // With nothing else in it, those words are what is searched for.
    assert.deepEqual(idsOf(yield* index.keyword("the who")), ["who"]);
    assert.lengthOf((yield* index.keyword("zebra downtime")).matches, 0);
  }).pipe(Effect.scoped),
);

it.effect("puts a mistyped word right only when nothing has it as typed", () =>
  Effect.gen(function* () {
    const index = yield* library({
      video: { title: "Lesson videos", day: 1, said: ["One copy has the subtitles drawn in"] },
      letter: { title: "Letter to the landlord", day: 2, said: ["It is 15 degrees in here"] },
      odd: { title: "Odd names", day: 3, said: ["The class is called thumbnial"] },
      pictures: { title: "Thumbnail memory", day: 4, said: ["Resize one at a time"] },
    });
    const video = yield* index.keyword("subtitels");
    assert.deepInclude(video.matches[0], {
      threadId: ThreadId.make("video"),
      messageId: MessageId.make("video:0"),
      literal: false,
      titleCorrection: "subtitles",
    });
    assert.include(video.matches[0]?.snippet ?? "", "subtitles");
    assert.deepEqual(idsOf(yield* index.keyword("landord degrees")), ["letter"]);
    const typed = yield* index.keyword("thumbnial");
    assert.deepEqual(
      typed.matches.map(({ threadId, literal }) => [String(threadId), literal]),
      [
        ["odd", true],
        ["pictures", false],
      ],
    );
    assert.lengthOf((yield* index.keyword("xqzwvkj")).matches, 0);
  }).pipe(Effect.scoped),
);

it.effect("finds chats with most of the words only when no chat has them all", () =>
  Effect.gen(function* () {
    const index = yield* library({
      trip: { title: "Trip along the river", day: 1, said: ["A campsite every evening"] },
      river: { title: "River levels", day: 2, said: ["Read them every hour"] },
    });
    const found = yield* index.keyword("bicycle trip campsite");
    assert.deepEqual(idsOf(found), ["trip"]);
    assert.deepInclude(found.matches[0], { literal: false, matchStrength: 0, closeness: -1 });
    assert.equal(found.matches[0]?.messageId, "trip:0");
    // One word of three, or of two, says too little.
    assert.lengthOf((yield* index.keyword("bicycle river weather")).matches, 0);
    assert.lengthOf((yield* index.keyword("bicycle river")).matches, 0);
    yield* index.upsert([doc("river:1", "river", "By bicycle, from the trip to the campsite")]);
    assert.deepEqual(idsOf(yield* index.keyword("bicycle trip campsite")), ["river"]);
  }).pipe(Effect.scoped),
);

it.effect("a search in one project isn't filled up by the chats of another", () =>
  Effect.gen(function* () {
    const index = yield* openSearchIndex(":memory:");
    const quiet = ProjectId.make("quiet"),
      busy = ProjectId.make("busy");
    const chats = [
      { threadId: "wanted", projectId: quiet, title: "Old notes", archived: false },
      ...Array.from({ length: 5 }, (_, i) => ({
        threadId: `busy-${i}`,
        projectId: busy,
        title: "Harbour",
        archived: false,
      })),
    ];
    yield* index.syncThreads(chats);
    yield* index.upsert(chats.map(({ threadId }) => doc(threadId, threadId, "Near the harbour")));
    yield* index.storeVectors(
      (yield* index.pending()).map((row) => ({
        ...row,
        vector: row.id.startsWith("wanted") ? [0.8, 0.6] : [1, 0],
      })),
    );
    assert.deepEqual(idsOf(yield* index.keyword("harbour", 2)), ["busy-0", "busy-1"]);
    assert.deepEqual(idsOf(yield* index.keyword("harbour", 2, undefined, quiet)), ["wanted"]);
    assert.deepEqual(idsOf(yield* index.keyword("harbuor", 2, undefined, quiet)), ["wanted"]);
    assert.deepEqual(idsOf(yield* index.semantic([1, 0], 2, quiet)), ["wanted"]);
  }).pipe(Effect.scoped),
);

it.effect("scoped search does not leak words or existence of chats outside its allowed scope", () =>
  Effect.gen(function* () {
    const index = yield* openSearchIndex(":memory:");
    const publicProject = ProjectId.make("public-project");
    const secretProject = ProjectId.make("secret-project");
    const sharedId = ThreadId.make("shared");
    yield* index.syncThreads([
      { threadId: sharedId, projectId: publicProject, title: "acmesecrer", archived: false },
      {
        threadId: "priv-same",
        projectId: publicProject,
        title: "Private in same project",
        archived: false,
      },
      {
        threadId: "priv-other",
        projectId: secretProject,
        title: "Private in other project",
        archived: false,
      },
    ]);
    yield* index.upsert([
      doc("shared:0", sharedId, "alpha beta notes harbour"),
      doc("priv-same:0", "priv-same", "alpha beta acmesecret secretword harbour"),
      doc("priv-other:0", "priv-other", "alpha beta acmesecret othersecret"),
    ]);
    yield* index.storeVectors(
      (yield* index.pending()).map((row) => ({
        ...row,
        vector: row.id.startsWith("shared:") ? [0.8, 0.6] : [1, 0],
      })),
    );
    // 1. Typo correction never pulls a word from outside the requested project or allowed thread set.
    const leakedProject = yield* index.keyword("acmesecrft", 10, undefined, publicProject, [
      sharedId,
    ]);
    assert.notEqual(leakedProject.matches[0]?.titleCorrection, "acmesecret");
    const leakedOther = yield* index.keyword("othersecre", 10, undefined, publicProject);
    assert.lengthOf(leakedOther.matches, 0);
    // Typo correction still works for words inside the allowed thread set.
    const ownTypo = yield* index.keyword("harbuor", 10, undefined, publicProject, [sharedId]);
    assert.deepEqual(idsOf(ownTypo), [sharedId]);
    assert.equal(ownTypo.matches[0]?.titleCorrection, "harbour");
    // 2. Forbidden chats matching a typo correction do not suppress appendMostWords on allowed chats.
    const oracle = yield* index.keyword("alpha beta secretwor", 10, undefined, publicProject, [
      sharedId,
    ]);
    assert.deepEqual(idsOf(oracle), [sharedId]);
    // 3. Higher-ranked private chats in the same project do not starve allowed chats at limit 1.
    const limitedKeyword = yield* index.keyword("harbour", 1, undefined, publicProject, [sharedId]);
    assert.deepEqual(idsOf(limitedKeyword), [sharedId]);
    const limitedSemantic = yield* index.semantic([1, 0], 1, publicProject, [sharedId]);
    assert.deepEqual(idsOf(limitedSemantic), [sharedId]);
  }).pipe(Effect.scoped),
);

const said = (
  index: Effect.Success<ReturnType<typeof openSearchIndex>>,
  query: string,
  input: Partial<SaidSearch & { readonly budgetMs: number }> = {},
) => index.said({ query, limit: 10, budgetMs: 60_000, ...input });

it.effect("finds what was said only in the chats asked for, however many others match better", () =>
  Effect.gen(function* () {
    const index = yield* openSearchIndex(":memory:");
    const others = Array.from({ length: 60 }, (_, at) => ({
      ...threads[0]!,
      threadId: `other-${at}`,
      projectId: "elsewhere",
      title: "Lantern plans",
      activityAt: "2026-12-01T00:00:00.000Z",
    }));
    yield* index.syncThreads([...others, ...threads]);
    yield* index.upsert([
      ...others.map(({ threadId }) => doc(`message-${threadId}`, threadId, "lantern")),
      doc("mine", "one", "Hang the lantern by the door"),
      doc("archived", "three", "The lantern broke"),
    ]);
    const ids = (input: Partial<SaidSearch>) =>
      said(index, "lantern", { limit: 2, ...input }).pipe(
        Effect.map(({ matches }) => matches.map(({ threadId }) => threadId)),
      );
    const projectId = ProjectId.make("project");
    const [one, two, three] = ["one", "two", "three"].map((id) => ThreadId.make(id));
    // Archived chats count like any other.
    assert.deepEqual(yield* ids({ projectId }), [one, three]);
    assert.deepEqual(yield* ids({ threadIds: [two!, three!] }), [three]);
    assert.deepEqual(yield* ids({ projectId, threadIds: [one!, ThreadId.make("other-1")] }), [one]);
    assert.deepEqual(yield* ids({ threadIds: [] }), []);
    assert.lengthOf(yield* ids({ limit: 50 }), 50);
  }).pipe(Effect.scoped),
);

it.effect("a model and a title word beat a passing mention of both", () =>
  Effect.gen(function* () {
    const index = yield* openSearchIndex(":memory:");
    yield* index.syncThreads([
      { ...threads[2]!, title: "Orchard review", model: "muse-large" },
      threads[1]!,
    ]);
    yield* index.upsert([doc("aside", "two", "The muse model could also help with the orchard")]);
    for (const page of [yield* index.keyword("muse orchard"), yield* said(index, "muse orchard")]) {
      assert.deepEqual(idsOf(page), ["three", "two"]);
      assert.equal(page.matches[0]?.matchedModel, "muse-large");
    }
  }).pipe(Effect.scoped),
);

it.effect("a version digit in a selected model does not outrank a real number", () =>
  Effect.gen(function* () {
    const index = yield* openSearchIndex(":memory:");
    yield* index.syncThreads([
      { ...threads[1]!, title: "Invoice review", model: "muse-5" },
      threads[2]!,
    ]);
    yield* index.upsert([doc("number", "three", "Please check invoice 5")]);
    assert.equal((yield* index.keyword("invoice 5")).matches[0]?.messageId, "number");
    assert.equal((yield* said(index, "invoice 5")).matches[0]?.messageId, "number");
  }).pipe(Effect.scoped),
);

it.effect("a model and words from a message find the message, also for an agent", () =>
  Effect.gen(function* () {
    const index = yield* openSearchIndex(":memory:");
    const model = "muse-ember-2.5";
    yield* index.syncThreads([
      { ...threads[2]!, model },
      { ...threads[1]!, model: "muse-ember-2.6" },
    ]);
    yield* index.upsert([
      doc("old", "three", "The orchard invoice is ready"),
      doc("wrong-model", "two", "An orchard invoice from another chat"),
    ]);
    for (const query of ["muse-ember-2.5 orchard", "orchard invoice muse-ember-2.5"]) {
      for (const page of [yield* index.keyword(query), yield* said(index, query)]) {
        assert.deepEqual(idsOf(page), ["three"], query);
        assert.deepInclude(page.matches[0], {
          matchedModel: model,
          messageId: MessageId.make("old"),
          archived: true,
        });
      }
      assert.isEmpty((yield* said(index, query, { threadIds: [ThreadId.make("two")] })).matches);
    }
    const first = yield* index.keyword("muse orchard", 1);
    assert.deepEqual(idsOf(first), ["two"]);
    assert.deepEqual(idsOf(yield* index.keyword("muse orchard", 1, first.nextCursor)), ["three"]);
    yield* index.patchThreads({ remove: [], upsert: [threads[2]!] });
    assert.isEmpty((yield* index.keyword("muse-ember-2.5 orchard")).matches);
    assert.isEmpty((yield* said(index, "2 orchard")).matches);
  }).pipe(Effect.scoped),
);

it.effect("a remembered sentence beats newer matches that just have the same keywords", () =>
  Effect.gen(function* () {
    const index = yield* openSearchIndex(":memory:");
    yield* index.syncThreads([threads[2]!, { ...threads[1]!, title: "Check the build" }]);
    yield* index.upsert([
      doc("exact", "three", "Please wait for the window to close before reconnecting."),
      doc("loose", "two", "Close the window and wait for replies."),
      doc("later", "three", "Close the window and wait again."),
    ]);
    const query = "wait for the window to close";
    const first = yield* index.keyword(query, 1);
    assert.equal(first.matches[0]?.messageId, "exact");
    assert.deepEqual(idsOf(yield* index.keyword(query, 1, first.nextCursor)), ["two"]);
    const agent = yield* said(index, query, { limit: 1 });
    assert.equal(agent.matches[0]?.messageId, "exact");
    assert.deepEqual(idsOf(yield* said(index, query, { threadIds: [ThreadId.make("two")] })), [
      "two",
    ]);
  }).pipe(Effect.scoped),
);

it.effect("an agent looking for a file sees the path before guesses without punctuation", () =>
  Effect.gen(function* () {
    const index = yield* openSearchIndex(":memory:");
    yield* index.syncThreads(threads);
    yield* index.upsert([
      doc("exact", "three", "Try src/ledger/total.ts first"),
      doc("loose", "two", "Move src ledger total ts to the top"),
      doc("later", "three", "src ledger total ts"),
    ]);
    const first = yield* said(index, "src/ledger/total.ts", { limit: 1 });
    assert.equal(first.matches[0]?.messageId, "exact");
    assert.deepEqual(idsOf(yield* said(index, "src/ledger/total.ts")), ["three", "two"]);
  }).pipe(Effect.scoped),
);

it.effect("says what was said: the newest message with the words, also of a chat named so", () =>
  Effect.gen(function* () {
    const index = yield* openSearchIndex(":memory:");
    yield* index.syncThreads([
      { ...threads[0]!, title: "Lantern plans" },
      { ...threads[1]!, title: "Lantern colors" },
      threads[2]!,
    ]);
    yield* index.upsert([
      doc("old", "one", "Hang the lantern by the door"),
      doc("new", "one", "Now hang the lanterns by the gate"),
      doc("later", "one", "Something else"),
      doc("first-half", "three", "Which lantern?"),
      doc("second-half", "three", "The one by the gate, in dashboardLantern.ts"),
    ]);
    const hits = (query: string) =>
      said(index, query).pipe(
        Effect.map(({ matches }) =>
          Object.fromEntries(matches.map((match) => [match.threadId, match.messageId])),
        ),
      );
    assert.deepEqual<unknown>(yield* hits("lantern"), {
      one: "new",
      two: null,
      three: "first-half",
    });
    // The words in different messages of one chat, and a part of a word.
    assert.deepEqual<unknown>(yield* hits("lantern dashboard"), { three: "second-half" });
    // A word that only holds a question together is not asked for.
    assert.deepEqual<unknown>(yield* hits("which gate"), { one: "new", three: "second-half" });
    assert.deepEqual<unknown>(yield* hits("boardlan"), { three: "second-half" });
    assert.deepEqual<unknown>(yield* hits("lantern nowhere"), {});
  }).pipe(Effect.scoped),
);

it.effect("stops looking for a word found everywhere, with the newest chats in hand", () =>
  Effect.gen(function* () {
    const index = yield* openSearchIndex(":memory:");
    yield* index.syncThreads(threads);
    yield* index.upsert([
      doc("oldest", "one", "the lantern"),
      ...Array.from({ length: 2_000 }, (_, at) => doc(`newer-${at}`, "two", "the door")),
    ]);
    const inTime = yield* said(index, "the");
    assert.isUndefined(inTime.complete);
    assert.lengthOf(inTime.matches, 2);
    const cutOff = yield* said(index, "the", { budgetMs: 0 });
    assert.isFalse(cutOff.complete);
    assert.deepEqual<unknown>(
      cutOff.matches.map(({ threadId, messageId }) => [threadId, messageId]),
      [["two", "newer-1999"]],
    );
  }).pipe(Effect.scoped),
);

it.effect("keeps project and chat filters for sparse, common and distributed matches", () =>
  Effect.gen(function* () {
    const index = yield* openSearchIndex(":memory:");
    yield* index.syncThreads(threads);
    yield* index.upsert([
      doc("gate", "one", "gate"),
      doc("oldest", "one", "the lantern"),
      ...Array.from({ length: 300 }, (_, at) => doc(`newer-${at}`, "two", "the door gate")),
    ]);
    // A common word outside an empty scope can't make its answer incomplete.
    const empty = yield* said(index, "the", {
      projectId: ProjectId.make("elsewhere"),
      threadIds: [ThreadId.make("two")],
      budgetMs: 0,
    });
    assert.deepEqual(empty, { matches: [] });
    // Both a rare word and one with many postings must respect the list of chats.
    const onlyOne = { threadIds: [ThreadId.make("one")] };
    for (const query of ["lantern", "door", "the"]) {
      const scoped = yield* said(index, query, onlyOne);
      assert.deepEqual<unknown>(
        scoped.matches.map((match) => match.messageId),
        query === "door" ? [] : ["oldest"],
      );
    }
    // The second word occurs in many unrelated messages before this chat's older match.
    const spread = yield* said(index, "lantern gate");
    assert.deepEqual<unknown>(
      spread.matches.map((match) => match.threadId),
      ["one"],
    );
  }).pipe(Effect.scoped),
);

it.effect(
  "shows the opening question on a full first page and finds later mentions on the next",
  () =>
    Effect.gen(function* () {
      const index = yield* openSearchIndex(":memory:");
      const chats = [
        { ...threads[0]!, title: "Horizon report" },
        { ...threads[1]!, firstUserMessageId: "opening" },
        { ...threads[2]!, title: "Horizon sketches" },
        { ...threads[0]!, threadId: "mention" },
      ];
      yield* index.syncThreads(chats);
      yield* index.upsert([
        doc("opening", "two", "How can I make the horizon of the city appear less hazy?"),
        { ...doc("echo", "two", "Horizon"), source: "assistant" },
        doc("later", "mention", "Under the horizon"),
      ]);
      const first = yield* index.keyword("horizon", 2);
      assert.equal(first.matches[0]?.messageId, "opening");
      assert.isDefined(first.nextCursor);
      const next = yield* index.keyword("horizon", 2, first.nextCursor);
      assert.deepEqual([...idsOf(first), ...idsOf(next)], ["two", "one", "three", "mention"]);
      // If the opening stops matching, the later message cannot keep it in the first tier.
      yield* index.updateActivity({ ...chats[1]!, firstUserMessageId: null });
      assert.deepEqual(idsOf(yield* index.keyword("horizon", 2)), ["one", "three"]);
      yield* index.patchThreads({ upsert: [{ ...chats[3]!, context: ["horizon"] }], remove: [] });
      assert.equal((yield* index.keyword("horizon", 1)).matches[0]?.messageId, "later");
    }).pipe(Effect.scoped),
);

it.effect("keeps the day in the final results for a two-word topic", () =>
  Effect.gen(function* () {
    const local = (date: string) =>
      DateTime.makeZonedUnsafe(`${date}T12:00:00Z`, {
        timeZone: DateTime.zoneMakeLocal(),
        adjustForTimeZone: true,
      });
    yield* TestClock.setTime(DateTime.toEpochMillis(local("2027-01-07")));
    const index = yield* openSearchIndex(":memory:");
    yield* index.syncThreads(
      ["2027-01-07", "2027-01-06"].map((date) => ({
        threadId: date,
        projectId: "project",
        title: "Shuttle timetable",
        archived: false,
        activityAt: DateTime.formatIso(local(date)),
      })),
    );
    const query = "shuttle timetable yesterday";
    const expected = ["2027-01-06", "2027-01-07"];
    assert.deepEqual(idsOf(yield* index.names(query)), expected);
    assert.deepEqual(idsOf(yield* index.keyword(query)), expected);
  }).pipe(Effect.scoped),
);

it.effect("reuses the keyword scan when paging an unchanged topic with a day beside it", () =>
  Effect.gen(function* () {
    let scans = 0;
    const index = yield* openSearchIndex(":memory:", { onKeywordScan: () => scans++ });
    yield* index.syncThreads(threads);
    yield* index.upsert(threads.map(({ threadId }) => doc(threadId, threadId, "saffron")));
    const first = yield* index.keyword("saffron today", 1);
    assert.isDefined(first.nextCursor);
    assert.isTrue(first.nextCursor?.dated);
    const firstScans = scans;
    const next = yield* index.keyword("saffron today", 1, first.nextCursor);
    assert.notEqual(next.matches[0]?.threadId, first.matches[0]?.threadId);
    assert.equal(scans, firstScans);
  }).pipe(Effect.scoped),
);

it.effect("does not switch a literal today search to a dated search when page 2 empties", () =>
  Effect.gen(function* () {
    const local = (date: string) =>
      DateTime.makeZonedUnsafe(`${date}T12:00:00Z`, {
        timeZone: DateTime.zoneMakeLocal(),
        adjustForTimeZone: true,
      });
    yield* TestClock.setTime(DateTime.toEpochMillis(local("2027-01-07")));
    const index = yield* openSearchIndex(":memory:");
    const todayIso = DateTime.formatIso(local("2027-01-07"));
    const olderIso = DateTime.formatIso(local("2027-01-05"));
    const literal = {
      threadId: "lit-1",
      projectId: "project",
      title: "Shuttle today",
      archived: false,
      activityAt: todayIso,
    };
    yield* index.syncThreads([
      literal,
      { ...literal, threadId: "lit-2", activityAt: olderIso },
      { ...literal, threadId: "other", title: "Shuttle notes", activityAt: olderIso },
    ]);
    const first = yield* index.keyword("shuttle today", 1);
    assert.equal(first.matches[0]?.threadId, "lit-1");
    assert.isDefined(first.nextCursor);
    assert.isFalse(first.nextCursor?.dated);
    yield* index.patchThreads({ upsert: [], remove: ["lit-2"] });
    const next = yield* index.keyword("shuttle today", 1, first.nextCursor);
    assert.deepEqual(idsOf(next), []);
    // A cursor from an older window can still fall back to the day.
    const legacy = { names: first.nextCursor!.names! };
    assert.deepEqual(idsOf(yield* index.keyword("shuttle today", 1, legacy)), ["lit-1"]);
  }).pipe(Effect.scoped),
);
