import { assert, it } from "@effect/vitest";
import { NodeId, ThreadId, type OrchestrationV2ThreadShell } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { v2ThreadShell } from "../../../../packages/client-runtime/src/state/orchestrationV2TestFixtures.ts";
import { omitIdleSubagentShells } from "../orchestration-v2/ShellStream.ts";
import { makeCache, overviewSummaryDigest, readOverviewDigest } from "./OverviewSummary.ts";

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

it.effect("reads the same digest without reading every idle subagent", () =>
  Effect.gen(function* () {
    const now = Date.UTC(2026, 11, 7, 6);
    const ago = (minutes: number) => DateTime.makeUnsafe(now - minutes * 60_000);
    const chat = (
      name: string,
      parent: string | null,
      fields: Partial<OrchestrationV2ThreadShell>,
    ): OrchestrationV2ThreadShell => ({
      ...v2ThreadShell,
      id: ThreadId.make(name),
      title: name,
      createdBy: parent === null ? "user" : "agent",
      status: "completed",
      latestRunCompletedAt: ago(5),
      lineage: {
        parentThreadId: parent === null ? null : ThreadId.make(parent),
        relationshipToParent: parent === null ? null : "subagent",
        rootThreadId: ThreadId.make(parent ?? name),
      },
      ...(parent === null
        ? {}
        : { forkedFrom: { type: "node" as const, nodeId: NodeId.make(`task:${name}`) } }),
      ...fields,
    });
    const working = { status: "running", activityRunStatus: "running" } as const;
    const waitingOn = (child: string) =>
      ({
        ...working,
        blockedOnThreadWait: true,
        overviewWaitTargets: [{ reference: NodeId.make(`task:${child}`) }],
      }) as const;
    const all = [
      chat("waits on a finished subagent", null, waitingOn("done")),
      chat("done", "waits on a finished subagent", {}),
      chat("holds a finished task", null, {
        ...working,
        pendingBackgroundTasks: [
          { taskId: "t", kind: "subagent", childThreadId: ThreadId.make("finished task") },
        ],
      }),
      chat("finished task", "holds a finished task", {}),
      chat("has a working subagent", null, {}),
      chat("working", "has a working subagent", working),
      chat("has a failed subagent", null, {}),
      chat("failed", "has a failed subagent", { status: "failed", lastError: "No disk" }),
      chat("failed by itself", null, { status: "failed", lastError: "No network" }),
      chat("has a subagent with a question", null, {}),
      chat("stopped", "has a subagent with a question", { status: "interrupted" }),
      chat("has old subagents", null, {}),
      ...Array.from({ length: 5 }, (_, index) => chat(`old ${index}`, "has old subagents", {})),
    ];
    const items = [
      { kind: "stopped", id: "s", threadId: ThreadId.make("stopped"), at: ago(1), text: "Stopped" },
    ];
    const read = new Set<string>();
    const projections = {
      getShellSnapshot: (options?: Parameters<typeof familyOf>[0]) => {
        const threads = familyOf(options);
        for (const thread of threads) read.add(thread.id);
        return Effect.succeed({
          schemaVersion: 1,
          snapshotSequence: 1,
          threads,
          archivedThreads: [],
        });
      },
      getThreadShell: (threadId: ThreadId) => {
        read.add(threadId);
        return Effect.succeed(all.find((thread) => thread.id === threadId) ?? null);
      },
    };
    const familyOf = (options?: {
      readonly omitIdleSubagents?: "provider" | "all" | undefined;
      readonly subagentFamilyOf?: ThreadId;
    }) =>
      options?.subagentFamilyOf === undefined
        ? omitIdleSubagentShells(
            // The database leaves idle subagents out before it knows who waits for them.
            all.filter(
              (thread) =>
                options?.omitIdleSubagents === undefined ||
                thread.lineage.parentThreadId === null ||
                thread.status !== "completed",
            ),
            options?.omitIdleSubagents,
          )
        : all.filter(
            (thread) =>
              thread.lineage.parentThreadId !== null &&
              thread.lineage.rootThreadId === options.subagentFamilyOf,
          );

    const digest = yield* readOverviewDigest(
      projections,
      { list: () => Effect.succeed({ items }) },
      now,
    );
    assert.deepEqual(digest, overviewSummaryDigest(all, items, now));
    for (const expected of ["its subagents are done", "No network", "Stopped"])
      assert.include(digest.text, expected);
    // Its lead hears of a failed subagent; one nobody has seen is among the items.
    assert.notInclude(digest.text, "No disk");
    assert.equal(digest.text.split("its subagents are done").length - 1, 2);
    assert.isFalse([...read].some((id) => id.startsWith("old ")));
  }),
);
