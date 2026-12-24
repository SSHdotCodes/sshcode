import { assert, it } from "@effect/vitest";
import {
  ThreadId,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import { v2ThreadShell as shellRow } from "../../../../packages/client-runtime/src/state/orchestrationV2TestFixtures.ts";
import {
  applyShellStreamEvent,
  mergeShellSnapshotProjects,
} from "../../../../packages/client-runtime/src/state/shellReducer.ts";
import { bufferLiveStream, resyncLiveTailOnOverflow } from "./LiveStreamBudget.ts";
import {
  makeSentThreadRows,
  readShellSnapshotInOrder,
  readThreadRowInOrder,
  readThreadRowsInOrder,
  rereadOlderThreadRows,
  skipUnchangedThreadShells,
} from "./ShellStream.ts";

const reduce = (items: ReadonlyArray<OrchestrationV2ShellStreamItem>) => {
  let snapshot: import("@t3tools/contracts").OrchestrationV2ShellSnapshot | null = null;
  const seen: Array<unknown> = [];
  for (const item of items) {
    if (item.kind === "snapshot")
      snapshot = mergeShellSnapshotProjects(
        snapshot,
        item.snapshot,
        item.resolvedRepositoryIdentityRoots === undefined
          ? undefined
          : { resolvedRepositoryIdentityRoots: item.resolvedRepositoryIdentityRoots },
      );
    else if (snapshot && item.kind !== "synchronized")
      snapshot = applyShellStreamEvent(snapshot, item);
    seen.push([
      item.kind,
      snapshot?.threads[0]?.title,
      snapshot?.threads[0]?.boxName,
      snapshot?.threads.length,
    ]);
  }
  return { seen, row: snapshot?.threads[0], count: snapshot?.threads.length ?? 0 };
};

it.effect("a deleted chat does not come back with an update that was on its way", () =>
  Effect.gen(function* () {
    const sentRows = makeSentThreadRows();
    const initial: OrchestrationV2ShellStreamItem = {
      kind: "snapshot",
      snapshot: {
        schemaVersion: 1,
        snapshotSequence: 1,
        projects: [],
        threads: [{ ...shellRow, title: "v0" }],
        archivedThreads: [],
      },
    };
    const rowA = (yield* readThreadRowInOrder(Effect.succeed({ ...shellRow, title: "v1" })))!;
    const rowB = (yield* readThreadRowInOrder(Effect.succeed({ ...shellRow, title: "v2" })))!;
    const rowC = (yield* readThreadRowInOrder(
      Effect.succeed({ ...shellRow, title: "v2-pre-delete" }),
    ))!;
    const items: Array<OrchestrationV2ShellStreamItem> = [
      initial,
      { kind: "thread.updated", sequence: 2, location: "active", thread: rowB },
      { kind: "thread.updated", sequence: 3, location: "active", thread: rowA },
      { kind: "thread.updated", sequence: 4, location: "active", thread: rowC },
    ];
    const out = yield* rereadOlderThreadRows(
      Stream.fromIterable(items),
      () => Effect.succeed(null),
      sentRows,
    ).pipe(Stream.runCollect);
    const result = reduce(Array.from(out));
    assert.equal(
      result.count,
      0,
      `DELETED THREAD RESURRECTED! count=${result.count} seen=${JSON.stringify(result.seen)}`,
    );
  }),
);

it.effect("a chat that returns after a new list is sent, though it looks unchanged", () =>
  Effect.gen(function* () {
    const sentRows = makeSentThreadRows();
    const q1 = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
    const q2 = yield* Queue.unbounded<OrchestrationV2ShellStreamItem, Cause.Done>();
    let tailOpens = 0;

    const makeRow = (title: string, threadId = shellRow.id) =>
      readThreadRowInOrder(
        Effect.succeed({ ...shellRow, id: threadId, title } as OrchestrationV2ThreadShell),
      ).pipe(Effect.map((r) => r!));

    const resynced = resyncLiveTailOnOverflow({
      afterSequence: 0,
      live: () => {
        tailOpens++;
        const q = tailOpens === 1 ? q1 : q2;
        return bufferLiveStream(skipUnchangedThreadShells(Stream.fromQueue(q), sentRows), {
          maxItems: 2,
        });
      },
      snapshot: Effect.sync(() => {
        // Authoritative resync snapshot: shellRow was archived during overflow, so threads is []!
        const snap: OrchestrationV2ShellStreamItem = {
          kind: "snapshot",
          snapshot: {
            schemaVersion: 1,
            snapshotSequence: 5,
            projects: [],
            threads: [],
            archivedThreads: [],
          },
        };
        return { items: [snap] as const, snapshotSequence: 5 };
      }),
    });

    const initial: OrchestrationV2ShellStreamItem = {
      kind: "snapshot",
      snapshot: {
        schemaVersion: 1,
        snapshotSequence: 0,
        projects: [],
        threads: [{ ...shellRow, title: "zero" }],
        archivedThreads: [],
      },
    };

    const stream = rereadOlderThreadRows(
      Stream.concat(Stream.make(initial), resynced),
      () => Effect.succeed({ ...shellRow, title: "A" }),
      sentRows,
    );

    const pull = yield* Stream.toPull(stream);
    const out: Array<OrchestrationV2ShellStreamItem> = [];
    out.push(...(yield* pull));
    // Client receives delta seq 1 (title "A") -> sentRows.changed(shellRow) = "A"
    yield* Queue.offer(q1, {
      kind: "thread.updated",
      sequence: 1,
      location: "active",
      thread: yield* makeRow("A"),
    });
    yield* TestClock.adjust(0);
    out.push(...(yield* pull));

    // Other threads overflow tail 1 while shellRow is archived!
    yield* Queue.offer(q1, {
      kind: "thread.updated",
      sequence: 2,
      location: "active",
      thread: yield* makeRow("o1", ThreadId.make("other-1")),
    });
    yield* Queue.offer(q1, {
      kind: "thread.updated",
      sequence: 3,
      location: "active",
      thread: yield* makeRow("o2", ThreadId.make("other-2")),
    });
    yield* Queue.offer(q1, {
      kind: "thread.updated",
      sequence: 4,
      location: "active",
      thread: yield* makeRow("o3", ThreadId.make("other-3")),
    });
    // Right after resync snapshot (threads: []), shellRow is UNARCHIVED (same title "A", archivedAt: null)!
    yield* Queue.offer(q2, {
      kind: "thread.updated",
      sequence: 6,
      location: "active",
      thread: yield* makeRow("A"),
    });
    yield* Queue.end(q2);
    yield* TestClock.adjust(0);

    while (true) {
      const next = yield* Effect.exit(pull);
      if (Exit.isFailure(next)) break;
      out.push(...next.value);
    }
    const result = reduce(out);
    assert.equal(
      result.count,
      1,
      `UNARCHIVED THREAD SKIPPED AS UNCHANGED! count=${result.count} seen=${JSON.stringify(result.seen)}`,
    );
  }).pipe(Effect.scoped),
);

it.effect("a name read before the list cannot replace the one in the list", () =>
  Effect.gen(function* () {
    const sentRows = makeSentThreadRows();
    const rowOld = { ...shellRow, title: "t", boxName: "old-box" } as OrchestrationV2ThreadShell;
    const rowNew = { ...shellRow, title: "t", boxName: "new-box" } as OrchestrationV2ThreadShell;
    const taggedOld = (yield* readThreadRowInOrder(Effect.succeed(rowOld)))!;
    const snapItem: OrchestrationV2ShellStreamItem = {
      kind: "snapshot",
      snapshot: {
        schemaVersion: 1,
        snapshotSequence: 5,
        projects: [],
        threads: [{ ...rowNew }],
        archivedThreads: [],
      },
    };
    const lateDecoPatch: OrchestrationV2ShellStreamItem = {
      kind: "snapshot",
      snapshot: {
        schemaVersion: 1,
        snapshotSequence: 5,
        projects: [],
        threads: [taggedOld],
        archivedThreads: [],
      },
      resolvedRepositoryIdentityRoots: [],
    };
    yield* readShellSnapshotInOrder(Effect.succeed({ snapshot: snapItem.snapshot }));
    const out = yield* rereadOlderThreadRows(
      Stream.make(snapItem, lateDecoPatch),
      () => Effect.succeed(rowNew),
      sentRows,
    ).pipe(Stream.runCollect);
    const result = reduce(Array.from(out));
    assert.equal(
      result.row?.boxName,
      "new-box",
      `Late decoration overwrote untagged initial snapshot boxName! seen=${JSON.stringify(result.seen)}`,
    );
  }),
);

it.effect("a row read together with others does not replace one that was read later", () =>
  Effect.gen(function* () {
    const together = yield* readThreadRowsInOrder(
      Effect.succeed({ threads: [{ ...shellRow, title: "old" }] }),
    );
    const newer = (yield* readThreadRowInOrder(Effect.succeed({ ...shellRow, title: "new" })))!;
    const out = yield* rereadOlderThreadRows(
      Stream.make<Array<OrchestrationV2ShellStreamItem>>(
        { kind: "thread.updated", sequence: 2, location: "active", thread: newer },
        { kind: "thread.updated", sequence: 3, location: "active", thread: together.threads[0]! },
      ),
      () => Effect.succeed(newer),
    ).pipe(Stream.runCollect);
    assert.deepEqual(
      Array.from(out).map((item) =>
        item.kind === "thread.updated" ? [item.sequence, item.thread.title] : item.kind,
      ),
      [
        [2, "new"],
        [3, "new"],
      ],
    );
  }),
);

it.effect("a list read before a newer name keeps that name", () =>
  Effect.gen(function* () {
    const sentRows = makeSentThreadRows();
    const rowStale = {
      ...shellRow,
      title: "stale-snap",
      boxName: "stale",
    } as OrchestrationV2ThreadShell;
    const rowFresh = {
      ...shellRow,
      title: "fresh-deco",
      boxName: "fresh",
    } as OrchestrationV2ThreadShell;
    const list = {
      snapshot: {
        schemaVersion: 1,
        snapshotSequence: 10,
        projects: [],
        threads: [rowStale],
        archivedThreads: [],
      },
    };
    yield* readShellSnapshotInOrder(Effect.succeed(list));
    const taggedFresh = (yield* readThreadRowInOrder(Effect.succeed(rowFresh)))!;
    const decoPatch: OrchestrationV2ShellStreamItem = {
      kind: "snapshot",
      snapshot: {
        schemaVersion: 1,
        snapshotSequence: 10,
        projects: [],
        threads: [taggedFresh],
        archivedThreads: [],
      },
      resolvedRepositoryIdentityRoots: [],
    };
    const resyncSnap: OrchestrationV2ShellStreamItem = {
      kind: "snapshot",
      snapshot: list.snapshot,
    };
    const out = yield* rereadOlderThreadRows(
      Stream.make(decoPatch, resyncSnap),
      () => Effect.succeed(rowFresh),
      sentRows,
    ).pipe(Stream.runCollect);
    const result = reduce(Array.from(out));
    assert.equal(
      result.row?.title,
      "fresh-deco",
      `Untagged resync snapshot overwrote fresher row! seen=${JSON.stringify(result.seen)}`,
    );
  }),
);

it.effect("rows of chats that went quiet are not kept", () =>
  Effect.gen(function* () {
    const sentRows = makeSentThreadRows();
    const items: Array<OrchestrationV2ShellStreamItem> = [];
    for (let i = 0; i < 500; i++) {
      const tid = ThreadId.make(`t-${i}`);
      const r = (yield* readThreadRowInOrder(
        Effect.succeed({ ...shellRow, id: tid, title: `t-${i}` } as OrchestrationV2ThreadShell),
      ))!;
      items.push({ kind: "thread.updated", sequence: i * 2 + 1, location: "active", thread: r });
      if (i < 250) {
        items.push({
          kind: "thread.removed",
          sequence: i * 2 + 2,
          location: "active",
          threadId: tid,
        });
      }
    }
    const stream = rereadOlderThreadRows(
      skipUnchangedThreadShells(Stream.fromIterable(items), sentRows),
      () => Effect.succeed(null),
      sentRows,
    );
    yield* Stream.runDrain(stream);
    yield* TestClock.adjust("10 seconds");
    const rFinal = (yield* readThreadRowInOrder(
      Effect.succeed({ ...shellRow, id: ThreadId.make("final"), title: "final" }),
    ))!;
    yield* Stream.runDrain(
      rereadOlderThreadRows(
        skipUnchangedThreadShells(
          Stream.make({
            kind: "thread.updated" as const,
            sequence: 9999,
            location: "active" as const,
            thread: rFinal,
          }),
          sentRows,
        ),
        () => Effect.succeed(null),
        sentRows,
      ),
    );
    assert.isAtMost(
      sentRows.changed.size,
      1,
      `sentRows.changed retained expired shells after 10s: size=${sentRows.changed.size}`,
    );
  }),
);

it.effect("a read that overlaps the shown one is done again", () =>
  Effect.gen(function* () {
    const early = yield* Deferred.make<OrchestrationV2ThreadShell>();
    const late = yield* Deferred.make<OrchestrationV2ThreadShell>();
    // The first read starts first but sees the newer name, as it finishes last.
    const first = yield* Effect.forkChild(readThreadRowInOrder(Deferred.await(late)), {
      startImmediately: true,
    });
    const second = yield* Effect.forkChild(readThreadRowInOrder(Deferred.await(early)), {
      startImmediately: true,
    });
    yield* Deferred.succeed(early, { ...shellRow, title: "old" });
    const old = (yield* Fiber.join(second))!;
    yield* Deferred.succeed(late, { ...shellRow, title: "new" });
    const newest = (yield* Fiber.join(first))!;
    const out = yield* rereadOlderThreadRows(
      Stream.fromIterable<OrchestrationV2ShellStreamItem>([
        { kind: "thread.updated", sequence: 1, location: "active", thread: newest },
        { kind: "thread.updated", sequence: 2, location: "active", thread: old },
      ]),
      () => Effect.succeed({ ...shellRow, title: "new" }),
    ).pipe(Stream.runCollect);
    assert.deepEqual(
      out.map((item) => (item.kind === "thread.updated" ? item.thread.title : item.kind)),
      ["new", "new"],
    );
  }),
);
