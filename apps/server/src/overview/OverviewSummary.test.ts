import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { v2ThreadShell } from "../../../../packages/client-runtime/src/state/orchestrationV2TestFixtures.ts";
import { makeCache, overviewSummaryDigest } from "./OverviewSummary.ts";

it.effect("shares one write between two clients and refreshes only on a new key or force", () =>
  Effect.gen(function* () {
    let key = "first";
    let writes = 0;
    const release = yield* Deferred.make<void>();
    const summary = yield* makeCache({
      read: () => Effect.sync(() => ({ key, text: key })),
      write: (digest) =>
        Effect.gen(function* () {
          writes++;
          yield* Deferred.await(release);
          return digest;
        }),
    });
    const [first, second] = yield* Effect.all([summary.get({}), summary.get({})], {
      concurrency: 2,
    });
    assert.isTrue(first.generating);
    assert.deepEqual(second, first);
    yield* Deferred.succeed(release, undefined);
    const [mac, phone] = yield* Effect.all(
      [summary.get({ wait: true }), summary.get({ wait: true })],
      { concurrency: 2 },
    );
    assert.deepEqual(mac, phone);
    assert.equal(mac.text, "first");
    assert.isFalse(mac.generating);
    assert.equal(writes, 1);

    key = "second";
    assert.deepEqual(yield* summary.get({}), mac);
    yield* TestClock.adjust("2 minutes");
    yield* summary.get({});
    assert.equal((yield* summary.get({ wait: true })).text, "second");
    assert.equal(writes, 2);

    yield* TestClock.adjust("2 minutes");
    assert.equal((yield* summary.get({})).text, "second");
    assert.equal(writes, 2);
    yield* summary.get({ force: true });
    const refreshed = yield* summary.get({ wait: true });
    assert.equal(refreshed.text, "second");
    assert.equal(writes, 3);
  }).pipe(Effect.scoped),
);

it.effect("publishes a failed generation once and lets the owner force a retry", () =>
  Effect.gen(function* () {
    let output: string | null = null;
    const summary = yield* makeCache({
      read: () => Effect.succeed({ key: "same", text: "digest" }),
      write: () => Effect.sync(() => output),
    });
    yield* summary.get({});
    const failure = yield* summary.get({ wait: true });
    assert.isTrue(failure.failed);
    assert.isFalse(failure.generating);
    output = "Recovered.";
    assert.deepEqual(yield* summary.get({}), failure);
    yield* summary.get({ force: true });
    const recovered = yield* summary.get({ wait: true });
    assert.equal(recovered.text, "Recovered.");
    assert.isFalse(recovered.failed);
  }).pipe(Effect.scoped),
);

it("leaves questions older than three days out of the summary", () => {
  const now = Date.UTC(2026, 11, 7, 6);
  const question = (id: string, ageMs: number) => ({
    kind: "question",
    id,
    threadId: v2ThreadShell.id,
    at: DateTime.makeUnsafe(now - ageMs),
    text: `Asked ${id}`,
  });
  const digest = overviewSummaryDigest(
    [v2ThreadShell],
    [question("fresh", 60 * 60_000), question("old", 51 * 24 * 60 * 60_000)],
    now,
  );
  assert.include(digest.text, "Asked fresh");
  assert.notInclude(digest.text, "Asked old");
  assert.notInclude(digest.key, '"old"');
});

it("omitting archived chats leaves the summary and its cache key unchanged", () => {
  const now = Date.UTC(2026, 11, 7, 6);
  const at = DateTime.makeUnsafe(now - 60_000);
  const question = {
    kind: "question",
    id: "archived",
    threadId: v2ThreadShell.id,
    at,
    text: "Old question",
  };
  const archived = { ...v2ThreadShell, archivedAt: at };
  assert.deepEqual(
    overviewSummaryDigest([archived], [question], now),
    overviewSummaryDigest([], [question], now),
  );
});
