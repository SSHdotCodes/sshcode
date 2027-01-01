import { describe, expect, it } from "@effect/vitest";
import type {
  ApplicationStoredEvent,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ShellStreamItem,
  OrchestrationV2StoredEvent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { MessageId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { isLiveStreamOverflow } from "./LiveStreamBudget.ts";
import {
  archiveForClient,
  archivedShellStreamItemFromThreadShell,
  buildActiveShellSnapshot,
  coalesceShellApplicationEvents,
  coalesceStoredThreadEvents,
  composeShellStreamWithEnrichment,
  dedupeShellEnrichment,
  type LiveShellDelta,
  loadShellSnapshotParts,
  makeLiveShellBacklog,
  newestOfProjects,
  newestOfThreadFamily,
  omitIdleSubagentShells,
  projectIdentitiesDigest,
  shellStreamItemFromEnrichmentRefresh,
  shellStreamItemFromThreadShell,
  shellStreamItemsFromInitialSnapshot,
  shellStreamItemsFromResumeSnapshot,
  skipUnchangedThreadShells,
  subagentRunsSince,
} from "./ShellStream.ts";

function project(sequence: number, id: string): ApplicationStoredEvent {
  return {
    sequence,
    aggregateKind: "project",
    aggregateId: id,
  } as ApplicationStoredEvent;
}

function thread(sequence: number, id: string): ApplicationStoredEvent {
  return {
    sequence,
    event: { threadId: id },
  } as ApplicationStoredEvent;
}

const emptyShellSnapshot = {
  schemaVersion: 1,
  snapshotSequence: 0,
  projects: [],
  threads: [],
  archivedThreads: [],
} as OrchestrationV2ShellSnapshot;

describe("buildActiveShellSnapshot", () => {
  it("never duplicates archived rows into the regular shell", () => {
    const active = shellFixture({ archivedAt: null });
    const archived = shellFixture({
      id: ThreadId.make("thread-archived"),
      archivedAt: "2026-07-30T00:00:00.000Z" as never,
    });

    expect(
      buildActiveShellSnapshot({
        projects: [],
        threads: {
          schemaVersion: 1,
          snapshotSequence: 4,
          threads: [active],
          archivedThreads: [archived],
        },
        snapshotSequence: 7,
      }),
    ).toEqual({
      schemaVersion: 1,
      snapshotSequence: 7,
      projects: [],
      threads: [active],
      archivedThreads: [],
    });
  });
});

describe("coalesceShellApplicationEvents", () => {
  it("keeps the newest event per aggregate and preserves sequence order", () => {
    expect(
      coalesceShellApplicationEvents([
        thread(2, "thread-a"),
        project(3, "project-a"),
        thread(4, "thread-b"),
        thread(5, "thread-a"),
        project(6, "project-a"),
      ]).map((event) => event.sequence),
    ).toEqual([4, 5, 6]);
  });
});

function storedThreadEvent(
  sequence: number,
  threadId: string,
  event: Record<string, unknown> = {},
): OrchestrationV2StoredEvent {
  return { sequence, event: { threadId, ...event } } as OrchestrationV2StoredEvent;
}

describe("loadShellSnapshotParts", () => {
  it.effect("decodes the threads after the read transaction releases the connection", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const steps: Array<string> = [];
      const step = <A>(name: string, value: A) =>
        Effect.serviceOption(sql.transactionService).pipe(
          Effect.map((transaction) => {
            steps.push(`${name}:${Option.isSome(transaction) ? "in" : "out of"} transaction`);
            return value;
          }),
        );
      const thread = shellFixture({});

      const snapshot = yield* loadShellSnapshotParts({
        sql,
        readThreads: step(
          "read threads",
          step("decode threads", {
            schemaVersion: 1,
            snapshotSequence: 3,
            threads: [thread],
            archivedThreads: [],
          }),
        ),
        listProjects: step("list projects", []),
        latestSequence: step("latest sequence", 7),
      });

      expect(steps).toEqual([
        "read threads:in transaction",
        "list projects:in transaction",
        "latest sequence:in transaction",
        "decode threads:out of transaction",
      ]);
      expect(snapshot.snapshotSequence).toBe(7);
      expect(snapshot.threads.threads).toEqual([thread]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

function shellFixture(overrides: Partial<OrchestrationV2ThreadShell>): OrchestrationV2ThreadShell {
  return { id: "thread-a", archivedAt: null, ...overrides } as OrchestrationV2ThreadShell;
}

it.effect("resumes only an identical archive, independently of active chat traffic", () =>
  Effect.gen(function* () {
    const row = shellFixture({ title: "First", archivedAt: DateTime.makeUnsafe(100) });
    const archive = { schemaVersion: 1, snapshotSequence: 2, projects: [], threads: [row] };
    expect(yield* archiveForClient(archive, undefined)).toBe(archive);
    const first = yield* archiveForClient(archive, null);
    expect(first.threads).toEqual([row]);
    expect(first.threadsDigest).toBeTruthy();
    const later = { ...archive, snapshotSequence: 200, threads: [{ ...row }] };
    expect(yield* archiveForClient(later, first.threadsDigest)).toEqual({
      ...first,
      snapshotSequence: 200,
      threads: [],
    });
    const changed = [{ ...row, title: "Edited" }];
    const edited = yield* archiveForClient({ ...later, threads: changed }, first.threadsDigest);
    expect(edited.threads).toEqual(changed);
    expect(edited.threadsDigest).not.toBe(first.threadsDigest);
    const empty = yield* archiveForClient({ ...later, threads: [] }, edited.threadsDigest);
    expect(empty.threadsDigest).not.toBe(edited.threadsDigest);
  }),
);

describe("coalesceStoredThreadEvents", () => {
  it("keeps the newest stored event per thread and preserves sequence order", () => {
    expect(
      coalesceStoredThreadEvents([
        storedThreadEvent(2, "thread-a"),
        storedThreadEvent(3, "thread-b"),
        storedThreadEvent(5, "thread-a"),
      ]).map((stored) => stored.sequence),
    ).toEqual([3, 5]);
  });

  it("a message that brings a chat back from the archive takes it off the archived list", () => {
    const back = shellFixture({ archivedAt: null });
    const items = coalesceStoredThreadEvents([
      storedThreadEvent(2, "thread-a", { type: "thread.archived" }),
      storedThreadEvent(3, "thread-a", { type: "thread.unarchived" }),
      storedThreadEvent(4, "thread-a", { type: "message.updated" }),
      storedThreadEvent(5, "thread-a", { type: "run.created" }),
    ]).map((stored) => archivedShellStreamItemFromThreadShell({ stored, shell: back }));
    expect(items).toEqual([{ kind: "thread.removed", sequence: 3, threadId: "thread-a" }]);
  });

  it("a deleted archived chat leaves the archived list though its agent stops right after", () => {
    const items = coalesceStoredThreadEvents([
      storedThreadEvent(3, "thread-a", {
        type: "thread.deleted",
        payload: { archivedAt: "2026-07-30T00:00:00.000Z" },
      }),
      storedThreadEvent(4, "thread-a", { type: "provider-session.updated" }),
    ]).map((stored) => archivedShellStreamItemFromThreadShell({ stored, shell: null }));
    expect(items).toEqual([{ kind: "thread.removed", sequence: 3, threadId: "thread-a" }]);
  });
});

describe("shellStreamItemFromThreadShell", () => {
  it("emits an active thread update when the shell is not archived", () => {
    const shell = shellFixture({ archivedAt: null });
    expect(
      shellStreamItemFromThreadShell({ stored: storedThreadEvent(4, "thread-a"), shell }),
    ).toEqual({
      kind: "thread.updated",
      sequence: 4,
      location: "active",
      thread: shell,
    });
  });

  it("removes archived threads from the active-only shell", () => {
    const shell = shellFixture({ archivedAt: "2026-07-30T00:00:00.000Z" as never });
    expect(
      shellStreamItemFromThreadShell({ stored: storedThreadEvent(4, "thread-a"), shell }),
    ).toEqual({
      kind: "thread.removed",
      sequence: 4,
      location: "active",
      threadId: "thread-a",
    });
  });

  it("emits an active-shell removal when an archived thread is deleted", () => {
    expect(
      shellStreamItemFromThreadShell({
        stored: storedThreadEvent(6, "thread-a", {
          type: "thread.deleted",
          payload: { archivedAt: "2026-07-30T00:00:00.000Z" },
        }),
        shell: null,
      }),
    ).toEqual({
      kind: "thread.removed",
      sequence: 6,
      location: "active",
      threadId: "thread-a",
      deleted: true,
    });
  });

  it("emits a removal from the active list for other missing shells", () => {
    expect(
      shellStreamItemFromThreadShell({
        stored: storedThreadEvent(6, "thread-a", {
          type: "thread.deleted",
          payload: { archivedAt: null },
        }),
        shell: null,
      }),
    ).toEqual({
      kind: "thread.removed",
      sequence: 6,
      location: "active",
      threadId: "thread-a",
      deleted: true,
    });
  });
});

describe("archivedShellStreamItemFromThreadShell", () => {
  it("emits an update for an archived shell", () => {
    const shell = shellFixture({ archivedAt: "2026-07-30T00:00:00.000Z" as never });
    expect(
      archivedShellStreamItemFromThreadShell({ stored: storedThreadEvent(4, "thread-a"), shell }),
    ).toEqual({ kind: "thread.updated", sequence: 4, thread: shell });
  });

  it("ignores active threads that never touched the archive", () => {
    expect(
      archivedShellStreamItemFromThreadShell({
        stored: storedThreadEvent(4, "thread-a", { type: "thread.settled" }),
        shell: shellFixture({ archivedAt: null }),
      }),
    ).toBeNull();
  });

  it("emits a removal when a thread leaves the archive", () => {
    expect(
      archivedShellStreamItemFromThreadShell({
        stored: storedThreadEvent(4, "thread-a", { type: "thread.unarchived" }),
        shell: shellFixture({ archivedAt: null }),
      }),
    ).toEqual({ kind: "thread.removed", sequence: 4, threadId: "thread-a" });
  });

  it("emits a removal when an archived thread is deleted", () => {
    expect(
      archivedShellStreamItemFromThreadShell({
        stored: storedThreadEvent(4, "thread-a", {
          type: "thread.deleted",
          payload: { archivedAt: "2026-07-30T00:00:00.000Z" },
        }),
        shell: null,
      }),
    ).toEqual({ kind: "thread.removed", sequence: 4, threadId: "thread-a" });
  });
});

describe("shellStreamItemFromEnrichmentRefresh", () => {
  it("batches nearby completion roots onto one snapshot item", () => {
    expect(
      shellStreamItemFromEnrichmentRefresh({
        snapshot: emptyShellSnapshot,
        changes: [
          { workspaceRoot: "/workspace/a" },
          { workspaceRoot: "/workspace/b" },
          { workspaceRoot: "/workspace/a" },
        ],
      }),
    ).toEqual({
      kind: "snapshot",
      snapshot: emptyShellSnapshot,
      resolvedRepositoryIdentityRoots: ["/workspace/a", "/workspace/b"],
    });
  });
});

describe("shellStreamItemsFromInitialSnapshot", () => {
  it("keeps thread rows out of the metadata-only enrichment frame", () => {
    const snapshot = {
      ...emptyShellSnapshot,
      projects: [
        { id: "project-a", workspaceRoot: "/workspace/a" },
        { id: "project-b", workspaceRoot: "/workspace/b" },
      ],
      threads: [shellFixture({})],
      archivedThreads: [shellFixture({ id: ThreadId.make("thread-archived"), archivedAt: null })],
    } as unknown as OrchestrationV2ShellSnapshot;

    const items = shellStreamItemsFromInitialSnapshot({
      snapshot,
      resolvedRepositoryIdentityRoots: ["/workspace/a"],
    });

    expect(items[0]).toEqual({ kind: "snapshot", snapshot });
    expect(items[1]).toMatchObject({
      kind: "snapshot",
      snapshot: {
        projects: [{ id: "project-a", workspaceRoot: "/workspace/a" }],
        threads: [],
        archivedThreads: [],
      },
      resolvedRepositoryIdentityRoots: ["/workspace/a"],
    });
    expect(JSON.stringify(items[1]).length).toBeLessThan(JSON.stringify(items[0]).length);
  });

  it("emits unmarked authoritative then same-sequence marked enrichment when roots resolved", () => {
    const snapshot = {
      ...emptyShellSnapshot,
      snapshotSequence: 7,
    } as OrchestrationV2ShellSnapshot;

    expect(
      shellStreamItemsFromInitialSnapshot({
        snapshot,
        resolvedRepositoryIdentityRoots: ["/workspace/a", "/workspace/a"],
      }),
    ).toEqual([
      { kind: "snapshot", snapshot },
      {
        kind: "snapshot",
        snapshot,
        resolvedRepositoryIdentityRoots: ["/workspace/a"],
      },
    ]);
  });

  it("emits only the unmarked authoritative snapshot when no roots resolved", () => {
    expect(
      shellStreamItemsFromInitialSnapshot({
        snapshot: emptyShellSnapshot,
        resolvedRepositoryIdentityRoots: [],
      }),
    ).toEqual([{ kind: "snapshot", snapshot: emptyShellSnapshot }]);
  });
});

describe("shellStreamItemsFromResumeSnapshot", () => {
  it("never repeats the authoritative shell snapshot", () => {
    expect(
      shellStreamItemsFromResumeSnapshot({
        snapshot: {
          ...emptyShellSnapshot,
          threads: [shellFixture({})],
        },
        resolvedRepositoryIdentityRoots: [],
      }),
    ).toEqual([]);
  });
});

describe("composeShellStreamWithEnrichment", () => {
  it.effect(
    "emits every initial item before enrichment even when enrichment is already ready",
    () =>
      Effect.gen(function* () {
        const initialSnapshot = {
          ...emptyShellSnapshot,
          snapshotSequence: 5,
        } as OrchestrationV2ShellSnapshot;
        const enrichmentSnapshot = {
          ...emptyShellSnapshot,
          snapshotSequence: 10,
        } as OrchestrationV2ShellSnapshot;

        const initialItems = shellStreamItemsFromInitialSnapshot({
          snapshot: initialSnapshot,
          resolvedRepositoryIdentityRoots: ["/workspace/a"],
        });
        // Enrichment stream is fully ready before the composed stream is pulled.
        const enrichment = Stream.make(
          shellStreamItemFromEnrichmentRefresh({
            snapshot: enrichmentSnapshot,
            changes: [{ workspaceRoot: "/workspace/b" }],
          }),
        );
        const tail = Stream.make(
          { kind: "synchronized" as const },
          {
            kind: "project.removed" as const,
            sequence: 6,
            projectId: "project-a",
          },
        );

        const items = Array.from(
          yield* composeShellStreamWithEnrichment({
            initial: Stream.fromIterable(initialItems),
            tail,
            enrichment,
          }).pipe(Stream.runCollect),
        );

        expect(items.slice(0, initialItems.length)).toEqual(initialItems);

        const enrichmentIndex = items.findIndex(
          (item) =>
            item.kind === "snapshot" &&
            "resolvedRepositoryIdentityRoots" in item &&
            item.resolvedRepositoryIdentityRoots?.includes("/workspace/b"),
        );
        expect(enrichmentIndex).toBeGreaterThanOrEqual(initialItems.length);

        for (let index = 0; index < initialItems.length; index++) {
          expect(items[index]).toEqual(initialItems[index]);
        }
      }),
  );

  it.effect("still interleaves enrichment with the post-prefix tail after initials drain", () =>
    Effect.gen(function* () {
      const items = Array.from(
        yield* composeShellStreamWithEnrichment({
          initial: Stream.make("initial-unmarked", "initial-marked"),
          tail: Stream.make("tail-a", "tail-b"),
          enrichment: Stream.make("enrichment"),
        }).pipe(Stream.runCollect),
      );

      expect(items.slice(0, 2)).toEqual(["initial-unmarked", "initial-marked"]);
      expect(items).toContain("enrichment");
      expect(items).toContain("tail-a");
      expect(items).toContain("tail-b");
      expect(items.indexOf("enrichment")).toBeGreaterThanOrEqual(2);
    }),
  );
});

describe("dedupeShellEnrichment", () => {
  const project = {
    id: ProjectId.make("project-a"),
    title: "A project",
    workspaceRoot: "/workspace/a",
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-09-01T00:00:00Z",
    updatedAt: "2026-09-01T00:00:00Z",
  };
  const initial = {
    kind: "snapshot" as const,
    snapshot: { ...emptyShellSnapshot, projects: [project] },
  };
  const marked = { ...initial, resolvedRepositoryIdentityRoots: [project.workspaceRoot] };

  it.effect(
    "keeps initial/resume resolution and real changes but drops sequence-only repeats",
    () =>
      Effect.gen(function* () {
        const repeated = {
          ...marked,
          snapshot: { ...marked.snapshot, snapshotSequence: 10, projects: [{ ...project }] },
        };
        const progressed = {
          ...repeated,
          resolvedRepositoryIdentityRoots: [project.workspaceRoot, "/workspace/b"],
        };
        const changed = {
          ...progressed,
          snapshot: { ...progressed.snapshot, projects: [{ ...project, title: "Renamed" }] },
        };
        const items = yield* Stream.make(
          initial,
          marked,
          repeated,
          progressed,
          changed,
          changed,
        ).pipe(dedupeShellEnrichment, Stream.runCollect);
        expect(items).toEqual([initial, marked, progressed, changed]);
        const resumed = Stream.make(marked, repeated).pipe(dedupeShellEnrichment);
        expect(yield* Stream.runCollect(resumed)).toEqual([marked]);
        expect(yield* Stream.runCollect(resumed)).toEqual([marked]);
      }),
  );

  it.effect("keeps authoritative snapshots and invalidates metadata after project deltas", () =>
    Effect.gen(function* () {
      const removed = { kind: "project.removed" as const, projectId: project.id, sequence: 2 };
      const updated = { kind: "project.updated" as const, project, sequence: 3 };
      const withThreads = {
        ...marked,
        snapshot: { ...marked.snapshot, threads: [shellFixture({})] },
      };
      const values = [
        initial,
        initial,
        marked,
        removed,
        marked,
        updated,
        marked,
        withThreads,
        withThreads,
      ];
      expect(
        yield* Stream.fromIterable(values).pipe(dedupeShellEnrichment, Stream.runCollect),
      ).toEqual(values);
    }),
  );

  it.effect(
    "deduplicates across thread deltas without dropping those deltas or identity clears",
    () =>
      Effect.gen(function* () {
        const delta = {
          kind: "thread.removed" as const,
          threadId: ThreadId.make("thread-a"),
          location: "active" as const,
          sequence: 2,
        };
        const resolved = {
          ...marked,
          snapshot: {
            ...marked.snapshot,
            projects: [
              {
                ...project,
                repositoryIdentity: {
                  canonicalKey: "github.com/test/repo",
                  locator: {
                    source: "git-remote" as const,
                    remoteName: "origin",
                    remoteUrl: "https://github.com/test/repo.git",
                  },
                },
              },
            ],
          },
        };
        expect(
          yield* Stream.make(marked, delta, marked, resolved, marked).pipe(
            dedupeShellEnrichment,
            Stream.runCollect,
          ),
        ).toEqual([marked, delta, resolved, marked]);
      }),
  );
});

describe("skipUnchangedThreadShells", () => {
  const at = (ms: number) => DateTime.makeUnsafe(Date.parse("2026-10-01T00:00:00.000Z") + ms);
  const shell = (
    id: string,
    overrides: Partial<OrchestrationV2ThreadShell> = {},
  ): OrchestrationV2ThreadShell => ({
    id: ThreadId.make(id),
    projectId: ProjectId.make("project-a"),
    title: "Thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: ThreadId.make(id), parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestVisibleMessage: null,
    hasActionableProposedPlan: false,
    itemCount: 1,
    visibleItemCount: 1,
    branch: null,
    status: "running",
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: null,
    latestUserMessageAt: null,
    createdAt: at(0),
    updatedAt: at(0),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    ...overrides,
  });
  type Step =
    | { readonly advanceMs: number }
    | Exclude<OrchestrationV2ShellStreamItem, { readonly kind: "snapshot" | "synchronized" }>;
  const updated = (sequence: number, thread: OrchestrationV2ThreadShell): Step => ({
    kind: "thread.updated",
    sequence,
    location: "active",
    thread,
  });
  const run = (steps: ReadonlyArray<Step>) =>
    Stream.fromIterable(steps).pipe(
      Stream.mapEffect((step) =>
        "advanceMs" in step
          ? TestClock.adjust(Duration.millis(step.advanceMs)).pipe(Effect.as(null))
          : Effect.succeed(step),
      ),
      Stream.filter((item) => item !== null),
      skipUnchangedThreadShells,
      Stream.runCollect,
      Effect.map((items) => Array.from(items, (item) => ("sequence" in item ? item.sequence : -1))),
    );

  it.effect("drops shells that only moved updatedAt, and resends them after a while", () =>
    Effect.gen(function* () {
      const sent = yield* run([
        updated(1, shell("a")),
        updated(2, shell("a", { updatedAt: at(100) })),
        updated(3, shell("a", { updatedAt: at(200), itemCount: 2, visibleItemCount: 2 })),
        updated(4, shell("a", { updatedAt: at(300), itemCount: 2, visibleItemCount: 2 })),
        updated(5, shell("b")),
        // The resend window is 5 s.
        { advanceMs: 5_000 },
        updated(6, shell("a", { updatedAt: at(5_300), itemCount: 2, visibleItemCount: 2 })),
      ]);
      expect(sent).toEqual([1, 3, 5, 6]);
    }),
  );

  it.effect("sends the next update after a removal", () =>
    Effect.gen(function* () {
      const sent = yield* run([
        updated(1, shell("a")),
        { kind: "thread.removed", sequence: 2, location: "active", threadId: ThreadId.make("a") },
        updated(3, shell("a")),
      ]);
      expect(sent).toEqual([1, 2, 3]);
    }),
  );
});

describe("composeShellStreamWithEnrichment for a slow client", () => {
  it.effect("takes a chunk from the tail only when asked, and keeps a read an extra overtook", () =>
    Effect.gen(function* () {
      let reads = 0;
      const tailItems = yield* Queue.unbounded<string>();
      const extras = yield* Queue.unbounded<string>();
      const stream = composeShellStreamWithEnrichment({
        initial: Stream.make("list"),
        tail: Stream.fromEffectRepeat(
          Effect.suspend(() => {
            reads += 1;
            return Queue.take(tailItems);
          }),
        ),
        enrichment: Stream.fromQueue(extras),
      });
      const pull = yield* Stream.toPull(stream);
      expect(yield* pull).toEqual(["list"]);
      yield* Queue.offerAll(tailItems, ["one", "two", "three"]);
      expect(yield* pull).toEqual(["one"]);
      yield* TestClock.adjust("1 second");
      expect(reads).toBe(1);
      expect(yield* pull).toEqual(["two"]);
      expect(yield* pull).toEqual(["three"]);

      // The client waits for the tail, and an extra comes first.
      yield* Queue.offer(extras, "extra");
      const next = yield* Effect.forkChild(pull);
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(next)).toEqual(["extra"]);
      yield* Queue.offer(tailItems, "four");
      expect(yield* pull).toEqual(["four"]);
      expect(reads).toBe(4);
    }).pipe(Effect.scoped),
  );

  it.effect("stops making enrichment for a client that no longer reads", () =>
    Effect.gen(function* () {
      let made = 0;
      const pull = yield* Stream.toPull(
        composeShellStreamWithEnrichment({
          initial: Stream.empty,
          tail: Stream.never,
          enrichment: Stream.fromEffectRepeat(
            Effect.sync(() => ++made).pipe(Effect.delay("250 millis")),
          ),
        }),
      );
      const first = yield* Effect.forkChild(pull);
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(first)).toEqual([1]);
      yield* TestClock.adjust("1 minute");
      expect(made).toBeLessThan(5);
      expect(yield* pull).toEqual([2]);
      expect(yield* pull).toEqual([3]);
    }).pipe(Effect.scoped),
  );

  it.effect("ends after both, and fails with either", () =>
    Effect.gen(function* () {
      const both = composeShellStreamWithEnrichment({
        initial: Stream.empty,
        tail: Stream.make("a", "b"),
        enrichment: Stream.make("extra"),
      });
      expect([...(yield* Stream.runCollect(both))].toSorted()).toEqual(["a", "b", "extra"]);
      for (const failing of [
        { tail: Stream.fail("tail"), enrichment: Stream.never },
        { tail: Stream.never, enrichment: Stream.fail("enrichment") },
      ]) {
        const error = yield* composeShellStreamWithEnrichment({
          initial: Stream.empty,
          ...failing,
        }).pipe(Stream.runDrain, Effect.flip);
        expect(["tail", "enrichment"]).toContain(error);
      }
    }),
  );
});

describe("makeLiveShellBacklog", () => {
  const removed = (id: string, sequence: number): LiveShellDelta => ({
    kind: "thread.removed",
    sequence,
    location: "active",
    threadId: ThreadId.make(id),
  });
  const sequences = (items: ReadonlyArray<LiveShellDelta>) => items.map((item) => item.sequence);

  it.effect("wakes a waiting client, and says when it is ready again", () =>
    Effect.gen(function* () {
      let waits = 0;
      const backlog = makeLiveShellBacklog<never>({
        onWaiting: () => {
          waits += 1;
        },
      });
      const pull = yield* Stream.toPull(backlog.stream);
      const first = yield* Effect.forkChild(pull);
      yield* Effect.yieldNow;
      expect([waits, backlog.isWaiting()]).toEqual([1, true]);
      expect(backlog.offer([removed("a", 1), removed("b", 2)])).toBe(true);
      expect(backlog.isWaiting()).toBe(false);
      expect(sequences(yield* Fiber.join(first))).toEqual([1, 2]);
      // Not asked for more yet: these wait, one per chat, by when each last changed.
      backlog.offer([removed("a", 3)]);
      backlog.offer([removed("c", 4), removed("a", 5)]);
      expect(waits).toBe(1);
      expect(sequences(yield* pull)).toEqual([4, 5]);
    }).pipe(Effect.scoped),
  );

  it.effect("asks for a fresh list once more chats changed than it may hold", () =>
    Effect.gen(function* () {
      const backlog = makeLiveShellBacklog<never>({ onWaiting: () => {}, maxItems: 2 });
      expect(backlog.offer([removed("a", 1), removed("b", 2), removed("a", 3)])).toBe(true);
      expect(backlog.offer([removed("c", 4)])).toBe(false);
      expect(backlog.offer([removed("a", 5)])).toBe(false);
      const pull = yield* Stream.toPull(backlog.stream);
      const error = yield* Effect.flip(pull);
      expect(isLiveStreamOverflow(error)).toBe(true);
    }).pipe(Effect.scoped),
  );
});

describe("omitIdleSubagentShells", () => {
  const row = (
    id: string,
    parent: string | null,
    overrides: Partial<OrchestrationV2ThreadShell> = {},
  ) =>
    shellFixture({
      id: ThreadId.make(id),
      lineage: {
        parentThreadId: parent === null ? null : ThreadId.make(parent),
        relationshipToParent: parent === null ? null : "subagent",
        rootThreadId: ThreadId.make("root"),
      },
      creationSource: "provider",
      createdBy: "agent",
      status: "completed",
      activityRunStatus: null,
      pendingRuntimeRequest: null,
      pendingBackgroundTasks: [],
      ...overrides,
    });

  it("keeps delegated tasks, workflows and side threads in cold shells", () => {
    const threads = [
      row("root", null),
      row("delegate-task", "root", { creationSource: "mcp" }),
      row("workflow", "root", { creationSource: "web" }),
      row("btw", null, {
        creationSource: "web",
        lineage: {
          parentThreadId: ThreadId.make("root"),
          relationshipToParent: "fork",
          rootThreadId: ThreadId.make("root"),
        },
      }),
      row("side", null, { creationSource: "server" }),
      row("provider-idle", "root"),
    ];
    expect(omitIdleSubagentShells(threads).map((thread) => thread.id)).toEqual([
      "root",
      "delegate-task",
      "workflow",
      "btw",
      "side",
    ]);
  });

  it("keeps pinned replies from idle provider subagents in both cold snapshots", () => {
    const pin = { messageId: MessageId.make("message:receipt"), pinnedAt: DateTime.makeUnsafe(0) };
    const threads = [
      row("root", null),
      row("saved", "root", { pinnedMessages: [pin] }),
      row("cleared", "root", { pinnedMessages: [] }),
    ];
    for (const mode of ["provider", "all"] as const) {
      expect(omitIdleSubagentShells(threads, mode).map((thread) => thread.id)).toEqual([
        "root",
        "saved",
      ]);
    }
  });

  it("drops idle leaf children but keeps live ones and the middle of nested chains", () => {
    const threads = [
      row("root", null),
      row("idle", "root"),
      row("running", "root", { activityRunStatus: "running" }),
      row("queued", "root", { status: "queued" }),
      row("asking", "root", {
        pendingRuntimeRequest: {
          id: "request" as never,
          kind: "user_input",
          createdAt: DateTime.makeUnsafe(0),
        },
      }),
      row("background", "root", {
        pendingBackgroundTasks: [{ kind: "subagent" } as never],
      }),
      // Idle, but a woken grandchild walks through it to reach the root's badge.
      row("middle", "root"),
      row("grandchild", "middle"),
    ];
    expect(omitIdleSubagentShells(threads).map((thread) => thread.id)).toEqual([
      "root",
      "running",
      "queued",
      "asking",
      "background",
      "middle",
    ]);
  });
  it("names a lead's older finished subagents instead of sending their rows", () => {
    const at = (minute: number) => DateTime.makeUnsafe(minute * 60_000);
    const family = [
      row("lead", "root"),
      row("sibling", "root", { latestRunCompletedAt: at(99) }),
      ...Array.from({ length: 40 }, (_, index) =>
        row(`done-${index}`, "lead", { latestRunCompletedAt: at(index) }),
      ),
      row("working", "lead", { activityRunStatus: "running" }),
      row("asked-again", "lead", { status: "queued", latestRunCompletedAt: at(0) }),
      row("grandchild", "done-39", { latestRunCompletedAt: at(98) }),
    ];
    const { threads, olderFinishedIds } = newestOfThreadFamily(family, ThreadId.make("lead"));
    expect(threads.map((thread) => thread.id)).toEqual([
      "lead",
      ...Array.from({ length: 12 }, (_, index) => `done-${28 + index}`),
      "working",
      "asked-again",
    ]);
    // Newest first, and together with the rows exactly the lead's own subagents.
    expect(olderFinishedIds).toEqual(
      Array.from({ length: 28 }, (_, index) => `done-${27 - index}`),
    );

    // A subagent's own chat brings the parents above it.
    expect(
      newestOfThreadFamily(family, ThreadId.make("grandchild")).threads.map((thread) => thread.id),
    ).toEqual(["lead", "done-39", "grandchild"]);
    expect(newestOfThreadFamily(family, ThreadId.make("deleted"))).toEqual({
      threads: [],
      olderFinishedIds: [],
    });
  });

  it("tells when subagents ran, from the first hour asked for", () => {
    const at = (hour: number) => DateTime.makeUnsafe(hour * 3_600_000);
    const ran = (id: string, start: number | null, end: number | null) =>
      row(id, "root", {
        latestRunRequestedAt: start === null ? null : at(start),
        latestRunStartedAt: start === null ? null : at(start),
        latestRunCompletedAt: end === null ? null : at(end),
      });
    const runs = subagentRunsSince(
      [
        ran("before", 1, 9),
        ran("into-it", 1, 11),
        ran("within", 12, 13),
        ran("never", null, null),
        // A run that never ended counts by its start.
        ran("cut-off", 12, null),
        ran("cut-off-before", 2, null),
      ],
      at(10),
    );
    expect(runs.map((run) => run.id)).toEqual(["into-it", "within", "cut-off"]);
    expect(runs[0]).toEqual({
      id: "into-it",
      providerInstanceId: row("into-it", "root").providerInstanceId,
      startedAt: at(1),
      completedAt: at(11),
    });
  });

  it("keeps what each project's last work can be, and leaves the rest", () => {
    const at = (minute: number) => DateTime.makeUnsafe(minute * 60_000);
    const work = (
      id: string,
      project: string,
      minute: number,
      worktreePath: string | null = null,
      overrides: Partial<OrchestrationV2ThreadShell> = {},
    ) =>
      row(id, "root", {
        projectId: project as never,
        updatedAt: at(minute),
        createdAt: at(minute),
        latestUserMessageAt: at(minute),
        worktreePath,
        ...overrides,
      });
    const kept = newestOfProjects([
      ...Array.from({ length: 50 }, (_, index) => work(`old-${index}`, "a", index)),
      work("tree-1-older", "a", 60, "/tree-1"),
      work("tree-2", "a", 61, "/tree-2"),
      work("tree-3", "a", 62, "/tree-3"),
      work("tree-3-newer", "a", 63, "/tree-3"),
      work("newest", "a", 70),
      work("written-to-last", "a", 10, null, { latestUserMessageAt: at(99) }),
      work("only-one", "b", 1),
    ]);
    expect(kept.map((thread) => thread.id)).toEqual([
      "tree-2",
      "tree-3-newer",
      "newest",
      "written-to-last",
      "only-one",
    ]);
  });

  it("keeps live ancestry and globally visible child state in the wider selection", () => {
    const threads = [
      row("root", null),
      row("idle-chain", "root", { creationSource: "mcp" }),
      row("idle-leaf", "idle-chain", { creationSource: "mcp" }),
      row("native-leaf", "root"),
      row("live-chain", "root", { creationSource: "mcp" }),
      row("live-leaf", "live-chain", { creationSource: "mcp", status: "running" }),
      row("user-started", "root", { creationSource: "mobile", createdBy: "user" }),
      row("unread", "root", { creationSource: "mcp", lastVisitedAt: DateTime.makeUnsafe(0) }),
      row("failed", "root", { creationSource: "mcp", status: "failed" }),
      row("plan", "root", { creationSource: "mcp", hasActionableProposedPlan: true }),
    ];
    expect(omitIdleSubagentShells(threads, "all").map((thread) => thread.id)).toEqual([
      "root",
      "live-chain",
      "live-leaf",
      "user-started",
      "unread",
      "failed",
      "plan",
    ]);
    const idleChild = threads[2]!;
    expect(
      shellStreamItemFromThreadShell({
        stored: { sequence: 21, event: { threadId: idleChild.id } },
        shell: idleChild,
      }),
    ).toMatchObject({ kind: "thread.updated", sequence: 21, thread: { id: idleChild.id } });
  });
});

describe("projectIdentitiesDigest", () => {
  it("is stable across project ordering and changes when repository identity changes", () => {
    const a = {
      id: ProjectId.make("project-a"),
      workspaceRoot: "/repo/a",
      repositoryIdentity: {
        canonicalKey: "github.com/org/a",
        locator: {
          source: "git-remote" as const,
          remoteName: "origin",
          remoteUrl: "https://github.com/org/a.git",
        },
        displayName: "org/a",
      },
    };
    const b = {
      id: ProjectId.make("project-b"),
      workspaceRoot: "/repo/b",
      repositoryIdentity: null,
    };
    const ab = projectIdentitiesDigest([a, b]);
    const ba = projectIdentitiesDigest([b, a]);
    expect(ab).toBe(ba);
    expect(ab).toHaveLength(16);
    expect(
      projectIdentitiesDigest([a, { ...b, repositoryIdentity: a.repositoryIdentity }]),
    ).not.toBe(ab);
  });

  it("propagates projectIdentities onto initial and resume snapshot frames", () => {
    const initial = shellStreamItemsFromInitialSnapshot({
      snapshot: emptyShellSnapshot,
      resolvedRepositoryIdentityRoots: [],
      projectIdentities: "0123456789abcdef",
    });
    expect(initial[0]).toMatchObject({
      kind: "snapshot",
      projectIdentities: "0123456789abcdef",
    });
    const resume = shellStreamItemsFromResumeSnapshot({
      snapshot: emptyShellSnapshot,
      resolvedRepositoryIdentityRoots: ["/repo/a"],
      projectIdentities: "fedcba9876543210",
    });
    expect(resume[0]).toMatchObject({
      kind: "snapshot",
      projectIdentities: "fedcba9876543210",
    });
  });
});
