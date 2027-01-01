import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  deriveThreadRelationshipGraph,
  immediateThreadRelationships,
  orderWebThreadLineageRows,
  reachableThreadRelationshipRows,
  recordedRelatedThreadIds,
  relatedThreadIds,
  resolveMergeBackTargetThreadId,
  resolveRelatedThreadRef,
  walkThreadRelationships,
  threadRelationshipRowStatus,
  threadsRelatedTo,
} from "./threadRelationships.ts";

describe("thread relationships", () => {
  it("draws the same rows from the related chats alone as from the full list", () => {
    const id = (name: string) => ThreadId.make(name);
    const row = (name: string, parent: string | null, relationshipToParent = "subagent") =>
      ({
        id: id(name),
        status: "completed",
        forkedFrom: null,
        lineage: { parentThreadId: parent === null ? null : id(parent), relationshipToParent },
      }) as never;
    const threads = [
      row("lead", null),
      row("chat", "lead"),
      row("child", "chat"),
      row("fork", "chat", "fork"),
      row("adopted", "somewhere"),
      row("source", null),
      row("member", "adopted"),
      row("sibling", "lead"),
      row("grandchild", "child"),
      row("stranger", null),
    ];
    const projection = {
      thread: { id: id("chat") },
      subagents: [
        { childThreadId: id("child"), status: "completed" },
        {
          childThreadId: id("adopted"),
          status: "completed",
          workflow: { agents: [{ childThreadId: "member" }, { childThreadId: null }] },
        },
        { childThreadId: id("deleted"), status: "completed" },
        { childThreadId: null, status: "running" },
      ],
      contextTransfers: [
        { sourceThreadId: id("source"), targetThreadId: id("chat"), status: "completed" },
      ],
    } as never;
    const related = threadsRelatedTo<(typeof threads)[number]>(
      threads,
      id("chat"),
      recordedRelatedThreadIds(projection, id("lead")),
      (thread) => thread,
    );
    expect(related.map((thread: { readonly id: ThreadId }) => thread.id)).toEqual(
      ["lead", "chat", "child", "fork", "adopted", "source", "member"].map(id),
    );
    const rows = (list: typeof threads) => {
      const graph = deriveThreadRelationshipGraph({
        threads: list,
        projection,
        around: id("chat"),
      });
      return immediateThreadRelationships(graph, id("chat")).map((entry) => ({
        ...entry,
        node: graph.nodes.get(entry.threadId),
      }));
    };
    expect(rows([...related])).toEqual(rows(threads));
    // Before the chat's own records arrive, its row still names its parent.
    expect(
      threadsRelatedTo<(typeof threads)[number]>(
        threads,
        id("chat"),
        recordedRelatedThreadIds(null, null),
        (thread) => thread,
      ),
    ).toHaveLength(4);
  });

  it("opens remote subagents without a local shell and keeps their own status", () => {
    const parent = ThreadId.make("parent");
    const child = ThreadId.make("child");
    const environmentId = EnvironmentId.make("mac");
    const remoteEnvironmentId = EnvironmentId.make("studio");
    const projection = {
      thread: { id: parent, lineage: { parentThreadId: null } },
      subagents: [
        { childThreadId: child, status: "running", remote: { environmentId: remoteEnvironmentId } },
      ],
      contextTransfers: [],
    } as never;
    const graph = deriveThreadRelationshipGraph({
      // Even an unrelated local chat with this id cannot replace the remote task.
      threads: [
        {
          id: child,
          status: "completed",
          latestRunId: "local-run",
          lineage: { parentThreadId: null },
        },
      ] as never,
      projection,
    });
    const row = immediateThreadRelationships(graph, parent)[0]!;
    expect(row.edge.status).toBe("running");
    expect(graph.nodes.get(child)).toMatchObject({
      missing: false,
      environmentId: remoteEnvironmentId,
      thread: null,
    });
    expect(resolveRelatedThreadRef(environmentId, projection, child)).toEqual({
      environmentId: remoteEnvironmentId,
      threadId: child,
    });
  });

  it("keeps a remote lead's child out of the local team with the same lead id", () => {
    const lead = ThreadId.make("lead");
    const child = ThreadId.make("child");
    const other = EnvironmentId.make("other");
    const threads = [
      { id: lead, lineage: { parentThreadId: null } },
      {
        id: child,
        lineage: {
          parentThreadId: lead,
          parentEnvironmentId: other,
          relationshipToParent: "subagent",
        },
      },
    ] as never;
    const team = deriveThreadRelationshipGraph({ threads, projection: null, around: lead });
    expect(immediateThreadRelationships(team, lead)).toEqual([]);
    expect(team.nodes.get(lead)?.thread?.id).toBe(lead);
    const worker = deriveThreadRelationshipGraph({ threads, projection: null, around: child });
    expect(worker.nodes.get(lead)?.environmentId).toBe(other);
  });

  it("opens a remote parent without treating it as an unavailable local chat", () => {
    const parent = ThreadId.make("parent");
    const child = ThreadId.make("child");
    const environmentId = EnvironmentId.make("studio");
    const parentEnvironmentId = EnvironmentId.make("mac");
    const thread = {
      id: child,
      status: "running",
      lineage: { parentThreadId: parent, parentEnvironmentId, relationshipToParent: "subagent" },
    };
    const projection = { thread, subagents: [], contextTransfers: [] } as never;
    const graph = deriveThreadRelationshipGraph({ threads: [thread] as never, projection });
    expect(graph.nodes.get(parent)).toMatchObject({
      missing: false,
      environmentId: parentEnvironmentId,
    });
    expect(resolveRelatedThreadRef(environmentId, projection, parent)).toEqual({
      environmentId: parentEnvironmentId,
      threadId: parent,
    });
    expect(resolveRelatedThreadRef(environmentId, projection, ThreadId.make("other"))).toEqual({
      environmentId,
      threadId: "other",
    });
  });

  it.each([
    ["running", "completed"],
    ["completed", "running"],
    ["running", "running"],
    ["completed", "completed"],
    ["waiting", "failed"],
    ["interrupted", "pending"],
  ])("keeps parent %s independent of child %s", (parentStatus, childStatus) => {
    const parent = ThreadId.make("parent");
    const child = ThreadId.make("child");
    const graph = deriveThreadRelationshipGraph({
      threads: [
        {
          id: parent,
          activityRunStatus: parentStatus,
          status: "cancelled",
          lineage: { parentThreadId: null },
        },
        {
          id: child,
          activityRunStatus: childStatus,
          lineage: { parentThreadId: parent, relationshipToParent: "fork" },
        },
      ] as never,
      projection: null,
    });
    expect(threadRelationshipRowStatus(graph, immediateThreadRelationships(graph, child)[0]!)).toBe(
      parentStatus,
    );
    expect(
      threadRelationshipRowStatus(graph, immediateThreadRelationships(graph, parent)[0]!),
    ).toBe(childStatus);
  });

  it("shows a parent held open by its subagents as waiting, as the sidebar does", () => {
    const parent = ThreadId.make("parent");
    const child = ThreadId.make("child");
    const subagentTask = { kind: "subagent", taskId: "task-child", childThreadId: child };
    const graph = deriveThreadRelationshipGraph({
      threads: [
        {
          id: parent,
          activityRunStatus: null,
          status: "completed",
          pendingBackgroundTasks: [subagentTask],
          lineage: { parentThreadId: null },
        },
        {
          id: child,
          activityRunStatus: "running",
          lineage: { parentThreadId: parent, relationshipToParent: "subagent" },
        },
      ] as never,
      projection: null,
    });
    const parentRow = immediateThreadRelationships(graph, child)[0]!;
    expect(threadRelationshipRowStatus(graph, parentRow)).toBe("waiting");
  });

  it("does not label a missing parent with its child's running status", () => {
    const parent = ThreadId.make("missing-parent");
    const child = ThreadId.make("child");
    const graph = deriveThreadRelationshipGraph({
      threads: [
        {
          id: child,
          status: "running",
          lineage: { parentThreadId: parent, relationshipToParent: "subagent" },
        },
      ] as never,
      projection: null,
    });
    expect(
      threadRelationshipRowStatus(graph, immediateThreadRelationships(graph, child)[0]!),
    ).toBeNull();
  });

  it("keeps an older activity run visible over a newer cancelled run", () => {
    const parent = ThreadId.make("thread-parent");
    const child = ThreadId.make("thread-child");
    const graph = deriveThreadRelationshipGraph({
      threads: [
        {
          id: child,
          title: "Active child",
          activityRunStatus: "running",
          status: "cancelled",
          forkedFrom: { type: "run", threadId: parent, runId: "run-parent" },
          lineage: {
            rootThreadId: parent,
            parentThreadId: parent,
            relationshipToParent: "subagent",
          },
        },
      ] as never,
      projection: null,
    });

    expect(graph.edges).toEqual([
      expect.objectContaining({ targetThreadId: child, status: "running" }),
    ]);
  });

  it("lists a task as working while it waits on work its finished child left", () => {
    const parent = ThreadId.make("thread-parent");
    const waiting = ThreadId.make("thread-waiting");
    const done = ThreadId.make("thread-done");
    const lineage = { parentThreadId: parent, relationshipToParent: "subagent" };
    // Both children ended their turns. One still runs a background command, so its task
    // waits; the parent's waiting bar and the sidebar count read the task.
    const graph = deriveThreadRelationshipGraph({
      threads: [
        { id: waiting, status: "completed", latestRunId: "run-waiting", lineage },
        { id: done, status: "completed", latestRunId: "run-done", lineage },
      ] as never,
      projection: {
        thread: { id: parent, lineage: { parentThreadId: null } },
        subagents: [
          { childThreadId: waiting, status: "running" },
          { childThreadId: done, status: "completed" },
        ],
        contextTransfers: [],
      } as never,
    });
    const statuses = new Map(
      immediateThreadRelationships(graph, parent).map((row) => [row.threadId, row.edge.status]),
    );
    expect(statuses.get(waiting)).toBe("running");
    expect(statuses.get(done)).toBe("completed");
  });

  it("keeps missing parents and cycles navigable without recursive traversal", () => {
    const root = ThreadId.make("thread-root");
    const child = ThreadId.make("thread-child");
    const missing = ThreadId.make("thread-missing");
    const graph = deriveThreadRelationshipGraph({
      threads: [
        {
          id: root,
          title: "Root",
          status: "completed",
          forkedFrom: { type: "run", threadId: child, runId: "run-cycle" },
          lineage: { rootThreadId: root, parentThreadId: child, relationshipToParent: "fork" },
        },
        {
          id: child,
          title: "Child",
          status: "completed",
          forkedFrom: { type: "run", threadId: missing, runId: "run-missing" },
          lineage: { rootThreadId: root, parentThreadId: missing, relationshipToParent: "fork" },
        },
      ] as never,
      projection: null,
    });

    expect(graph.nodes.get(missing)?.missing).toBe(true);
    expect(relatedThreadIds(graph, root)).toEqual([child]);
    expect(relatedThreadIds(graph, child)).toEqual([root, missing]);
    expect(
      walkThreadRelationships(graph, root).map(({ threadId, depth }) => [threadId, depth]),
    ).toEqual([
      [child, 1],
      [missing, 2],
    ]);
    expect(immediateThreadRelationships(graph, root).map(({ threadId }) => threadId)).toEqual([
      child,
    ]);
  });

  it("finds the same neighbours when asked only for one chat's", () => {
    const shell = (id: string, parent: string | null, relationshipToParent = "subagent") => ({
      id: ThreadId.make(id),
      status: "completed",
      lineage: { parentThreadId: parent, relationshipToParent },
    });
    const threads = [
      shell("root", null, "root"),
      shell("lead", "root"),
      shell("child", "lead"),
      shell("fork", "lead", "fork"),
      shell("grandchild", "child"),
      shell("stranger", "elsewhere"),
    ] as never;
    const lead = ThreadId.make("lead");
    const all = deriveThreadRelationshipGraph({ threads, projection: null });
    const near = deriveThreadRelationshipGraph({ threads, projection: null, around: lead });
    expect(immediateThreadRelationships(near, lead)).toEqual(
      immediateThreadRelationships(all, lead),
    );
    expect(near.edges).toHaveLength(3);
    expect(near.nodes.get(ThreadId.make("grandchild"))?.missing).toBe(false);
  });

  it("leaves out a fork that was deleted and keeps a subagent that has a record", () => {
    const parent = ThreadId.make("thread-parent");
    const deletedFork = ThreadId.make("thread-deleted-fork");
    const deletedChild = ThreadId.make("thread-deleted-child");
    const graph = deriveThreadRelationshipGraph({
      threads: [
        {
          id: parent,
          title: "Parent",
          status: "completed",
          archivedAt: null,
          forkedFrom: null,
          lineage: { rootThreadId: parent, parentThreadId: null, relationshipToParent: null },
        },
      ] as never,
      projection: {
        thread: { id: parent },
        subagents: [{ childThreadId: deletedChild, status: "completed" }],
        // The fork never ran, so its transfer stays pending after the chat is gone.
        contextTransfers: [
          { sourceThreadId: parent, targetThreadId: deletedFork, status: "pending" },
        ],
      } as never,
    });
    const rows = immediateThreadRelationships(graph, parent);
    expect(rows.map((row) => row.threadId)).toEqual([deletedChild, deletedFork]);

    expect(
      reachableThreadRelationshipRows(graph, rows, (threadId) => threadId === deletedChild).map(
        (row) => row.threadId,
      ),
    ).toEqual([deletedChild]);
  });

  it("combines subagent and transfer edges with archived shell state", () => {
    const parent = ThreadId.make("thread-parent");
    const child = ThreadId.make("thread-child");
    const transferTarget = ThreadId.make("thread-transfer");
    const graph = deriveThreadRelationshipGraph({
      threads: [
        {
          id: parent,
          title: "Parent",
          status: "completed",
          archivedAt: null,
          forkedFrom: null,
          lineage: { rootThreadId: parent, parentThreadId: null, relationshipToParent: null },
        },
        {
          id: child,
          title: "Subagent",
          status: "completed",
          archivedAt: "2026-06-24T00:00:00.000Z",
          forkedFrom: null,
          lineage: {
            rootThreadId: parent,
            parentThreadId: parent,
            relationshipToParent: "subagent",
          },
        },
      ] as never,
      projection: {
        thread: { id: parent },
        subagents: [{ childThreadId: child, status: "completed" }],
        contextTransfers: [
          {
            sourceThreadId: child,
            targetThreadId: transferTarget,
            status: "completed",
          },
        ],
      } as never,
    });

    expect(graph.nodes.get(child)?.thread?.archivedAt).not.toBeNull();
    expect(graph.nodes.get(transferTarget)?.missing).toBe(true);
    expect(graph.edges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sourceThreadId: parent,
          targetThreadId: child,
          kind: "subagent",
        }),
        expect.objectContaining({
          sourceThreadId: child,
          targetThreadId: transferTarget,
          kind: "transfer",
        }),
      ]),
    );
  });

  it.each([
    ["running", "running", "running"],
    ["waiting", "completed", "waiting"],
    [null, "queued", "queued"],
    [null, "failed", "failed"],
    [null, "interrupted", "interrupted"],
    [null, "cancelled", "cancelled"],
    [null, "completed", "completed"],
    [null, "rolled_back", "interrupted"],
  ])(
    "shows child activity %s and latest status %s as %s after its delegated task settled",
    (childActivity, childStatus, expected) => {
      const parent = ThreadId.make("thread-parent");
      const child = ThreadId.make("thread-child");
      const graph = deriveThreadRelationshipGraph({
        threads: [
          { id: parent, status: "completed", forkedFrom: null, lineage: { parentThreadId: null } },
          {
            id: child,
            status: childStatus,
            activityRunStatus: childActivity,
            latestRunId: "run-child-followup",
            forkedFrom: null,
            lineage: { parentThreadId: parent, relationshipToParent: "subagent" },
          },
        ] as never,
        projection: {
          thread: { id: parent },
          subagents: [{ childThreadId: child, status: "completed" }],
          contextTransfers: [],
        } as never,
      });

      const row = immediateThreadRelationships(graph, parent)[0]!;
      expect(threadRelationshipRowStatus(graph, row)).toBe(expected);
    },
  );

  it("shows a subagent whose failed try is followed by another one by itself as running", () => {
    const parent = ThreadId.make("thread-parent");
    const child = ThreadId.make("thread-child");
    for (const subagents of [[], [{ childThreadId: child, status: "failed" }]]) {
      const graph = deriveThreadRelationshipGraph({
        threads: [
          { id: parent, status: "completed", forkedFrom: null, lineage: { parentThreadId: null } },
          {
            id: child,
            status: "failed",
            providerRetryAt: "2026-08-01T11:03:00.000Z",
            activityRunStatus: null,
            latestRunId: "run-child",
            forkedFrom: null,
            lineage: { parentThreadId: parent, relationshipToParent: "subagent" },
          },
        ] as never,
        projection: { thread: { id: parent }, subagents, contextTransfers: [] } as never,
      });
      const row = immediateThreadRelationships(graph, parent)[0]!;
      expect(row.edge.status).toBe("running");
      expect(threadRelationshipRowStatus(graph, row)).toBe("running");
    }
  });

  it("keeps the live shell when an archived snapshot contains the same thread id", () => {
    const parent = ThreadId.make("thread-parent");
    const staleParent = ThreadId.make("thread-stale-parent");
    const child = ThreadId.make("thread-child");
    const liveChild = {
      id: child,
      title: "Live child",
      status: "running",
      archivedAt: null,
      forkedFrom: { type: "run", threadId: parent, runId: "run-live" },
      lineage: {
        rootThreadId: parent,
        parentThreadId: parent,
        relationshipToParent: "fork",
      },
    } as const;
    const staleArchivedChild = {
      ...liveChild,
      title: "Stale archived child",
      status: "completed",
      archivedAt: "2026-06-24T00:00:00.000Z",
      forkedFrom: { type: "run", threadId: staleParent, runId: "run-stale" },
      lineage: {
        rootThreadId: staleParent,
        parentThreadId: staleParent,
        relationshipToParent: "fork",
      },
    } as const;

    const graph = deriveThreadRelationshipGraph({
      threads: [liveChild, staleArchivedChild] as never,
      projection: null,
    });

    expect(graph.nodes.get(child)?.thread).toMatchObject({
      title: "Live child",
      status: "running",
      archivedAt: null,
    });
    expect(graph.edges).toEqual([
      expect.objectContaining({
        sourceThreadId: parent,
        targetThreadId: child,
      }),
    ]);
    expect(graph.nodes.has(staleParent)).toBe(false);
  });

  it("resolves merge-back only for forks and prefers the recorded fork source", () => {
    const source = ThreadId.make("thread-source");
    const fallbackParent = ThreadId.make("thread-parent");
    const fork = ThreadId.make("thread-fork");

    expect(
      resolveMergeBackTargetThreadId({
        thread: {
          id: fork,
          forkedFrom: { type: "run", threadId: source, runId: "run-source" },
          lineage: {
            rootThreadId: source,
            parentThreadId: fallbackParent,
            relationshipToParent: "fork",
          },
        },
      } as never),
    ).toBe(source);
    expect(
      resolveMergeBackTargetThreadId({
        thread: {
          id: fork,
          forkedFrom: null,
          lineage: {
            rootThreadId: source,
            parentThreadId: fallbackParent,
            relationshipToParent: "fork",
          },
        },
      } as never),
    ).toBe(fallbackParent);
    expect(
      resolveMergeBackTargetThreadId({
        thread: {
          id: fork,
          forkedFrom: null,
          lineage: {
            rootThreadId: source,
            parentThreadId: fallbackParent,
            relationshipToParent: "subagent",
          },
        },
      } as never),
    ).toBeNull();
  });
});

const current = ThreadId.make("thread-current");

function forkShell(input: {
  readonly id: ThreadId;
  readonly parentThreadId: ThreadId | null;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly status?: string;
}) {
  return {
    id: input.id,
    title: input.id,
    status: input.status ?? "completed",
    archivedAt: null,
    forkedFrom:
      input.parentThreadId === null
        ? null
        : { type: "run", threadId: input.parentThreadId, runId: `run-${input.id}` },
    lineage: {
      rootThreadId: input.parentThreadId ?? input.id,
      parentThreadId: input.parentThreadId,
      relationshipToParent: input.parentThreadId === null ? null : "fork",
    },
    createdAt: input.createdAt === undefined ? undefined : DateTime.makeUnsafe(input.createdAt),
    updatedAt: DateTime.makeUnsafe(input.updatedAt ?? "2026-06-20T00:00:00.000Z"),
  };
}

function orderedLineageIds(input: {
  readonly threads: ReadonlyArray<unknown>;
  readonly mergeTargetThreadId?: ThreadId | null;
  readonly projection?: unknown;
}): ReadonlyArray<ThreadId> {
  const graph = deriveThreadRelationshipGraph({
    threads: input.threads as never,
    projection: (input.projection ?? null) as never,
  });
  return orderWebThreadLineageRows({
    graph,
    rows: immediateThreadRelationships(graph, current),
    currentThreadId: current,
    mergeTargetThreadId: input.mergeTargetThreadId ?? null,
  }).map(({ threadId }) => threadId);
}

describe("web thread lineage ordering", () => {
  it("orders sibling forks newest created first", () => {
    const oldest = ThreadId.make("thread-fork-oldest");
    const middle = ThreadId.make("thread-fork-middle");
    const newest = ThreadId.make("thread-fork-newest");

    expect(
      orderedLineageIds({
        threads: [
          forkShell({ id: current, parentThreadId: null, createdAt: "2026-06-01T00:00:00.000Z" }),
          forkShell({
            id: oldest,
            parentThreadId: current,
            createdAt: "2026-06-02T00:00:00.000Z",
          }),
          forkShell({
            id: middle,
            parentThreadId: current,
            createdAt: "2026-06-03T00:00:00.000Z",
          }),
          forkShell({
            id: newest,
            parentThreadId: current,
            createdAt: "2026-06-04T00:00:00.000Z",
          }),
        ],
      }),
    ).toEqual([newest, middle, oldest]);
  });

  it("does not reorder when related-thread activity arrives", () => {
    const first = ThreadId.make("thread-fork-a");
    const second = ThreadId.make("thread-fork-b");
    const third = ThreadId.make("thread-fork-c");
    const before = orderedLineageIds({
      threads: [
        forkShell({ id: current, parentThreadId: null, createdAt: "2026-06-01T00:00:00.000Z" }),
        forkShell({ id: first, parentThreadId: current, createdAt: "2026-06-02T00:00:00.000Z" }),
        forkShell({ id: second, parentThreadId: current, createdAt: "2026-06-03T00:00:00.000Z" }),
        forkShell({ id: third, parentThreadId: current, createdAt: "2026-06-04T00:00:00.000Z" }),
      ],
    });

    // The shell snapshot arrives ordered by `updated_at`, and a client-side
    // `thread.updated` re-appends the shell it replaces, so both the input
    // order and the mutable timestamps move under us while the panel is open.
    const after = orderedLineageIds({
      threads: [
        forkShell({
          id: second,
          parentThreadId: current,
          createdAt: "2026-06-03T00:00:00.000Z",
          updatedAt: "2026-07-30T00:00:00.000Z",
          status: "running",
        }),
        forkShell({ id: third, parentThreadId: current, createdAt: "2026-06-04T00:00:00.000Z" }),
        forkShell({ id: current, parentThreadId: null, createdAt: "2026-06-01T00:00:00.000Z" }),
        forkShell({
          id: first,
          parentThreadId: current,
          createdAt: "2026-06-02T00:00:00.000Z",
          updatedAt: "2026-07-31T00:00:00.000Z",
          status: "failed",
        }),
      ],
    });

    expect(before).toEqual([third, second, first]);
    expect(after).toEqual(before);
  });

  it("pins the parent first and a distinct merge-back target second", () => {
    // The panel keeps its two action rows in place regardless of creation time:
    // parent first, then a merge-back target that is not the parent. The two
    // diverge while a shell update and its projection disagree about the fork
    // source, which is exactly when a moving row would misfire a merge.
    const parent = ThreadId.make("thread-parent");
    const mergeTarget = ThreadId.make("thread-merge-target");
    const newestFork = ThreadId.make("thread-newest-fork");

    expect(
      orderedLineageIds({
        threads: [
          forkShell({ id: parent, parentThreadId: null, createdAt: "2026-06-01T00:00:00.000Z" }),
          forkShell({
            id: current,
            parentThreadId: parent,
            createdAt: "2026-06-02T00:00:00.000Z",
          }),
          forkShell({
            id: mergeTarget,
            parentThreadId: current,
            createdAt: "2026-06-03T00:00:00.000Z",
          }),
          forkShell({
            id: newestFork,
            parentThreadId: current,
            createdAt: "2026-06-09T00:00:00.000Z",
          }),
        ],
        mergeTargetThreadId: mergeTarget,
      }),
    ).toEqual([parent, mergeTarget, newestFork]);
  });

  it("sinks missing nodes and shells without a decoded createdAt", () => {
    const missingTransfer = ThreadId.make("thread-missing-transfer");
    const undated = ThreadId.make("thread-undated-fork");
    const dated = ThreadId.make("thread-dated-fork");

    expect(
      orderedLineageIds({
        threads: [
          forkShell({ id: current, parentThreadId: null, createdAt: "2026-06-01T00:00:00.000Z" }),
          forkShell({ id: undated, parentThreadId: current }),
          forkShell({ id: dated, parentThreadId: current, createdAt: "2026-06-02T00:00:00.000Z" }),
        ],
        projection: {
          thread: { id: current },
          subagents: [],
          contextTransfers: [
            { sourceThreadId: current, targetThreadId: missingTransfer, status: "completed" },
          ],
        },
      }),
    ).toEqual([dated, missingTransfer, undated]);
  });

  it("breaks equal creation times by thread id", () => {
    const first = ThreadId.make("thread-fork-a");
    const second = ThreadId.make("thread-fork-b");
    const third = ThreadId.make("thread-fork-c");

    expect(
      orderedLineageIds({
        threads: [
          forkShell({ id: current, parentThreadId: null, createdAt: "2026-06-01T00:00:00.000Z" }),
          forkShell({ id: third, parentThreadId: current, createdAt: "2026-06-02T00:00:00.000Z" }),
          forkShell({ id: first, parentThreadId: current, createdAt: "2026-06-02T00:00:00.000Z" }),
          forkShell({ id: second, parentThreadId: current, createdAt: "2026-06-02T00:00:00.000Z" }),
        ],
      }),
    ).toEqual([first, second, third]);
  });
});
