import {
  isOrchestrationV2WorkActive,
  type EnvironmentId,
  type ScopedThreadRef,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  ThreadId,
} from "@t3tools/contracts";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { shownRunStatus } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";

export type ThreadRelationshipKind = "parent" | "fork" | "subagent" | "transfer";

export interface ThreadRelationshipNode {
  readonly threadId: ThreadId;
  readonly thread: OrchestrationV2ThreadShell | null;
  readonly missing: boolean;
  readonly environmentId?: EnvironmentId;
}

export interface ThreadRelationshipEdge {
  readonly sourceThreadId: ThreadId;
  readonly targetThreadId: ThreadId;
  readonly kind: ThreadRelationshipKind;
  readonly status: string | null;
}

export interface ThreadRelationshipGraph {
  readonly nodes: ReadonlyMap<ThreadId, ThreadRelationshipNode>;
  readonly edges: ReadonlyArray<ThreadRelationshipEdge>;
}

export interface ThreadRelationshipWalkRow {
  readonly threadId: ThreadId;
  readonly fromThreadId: ThreadId;
  readonly depth: number;
  readonly edge: ThreadRelationshipEdge;
}

export function resolveMergeBackTargetThreadId(
  projection: Pick<OrchestrationV2ThreadProjection, "thread"> | null,
): ThreadId | null {
  if (projection?.thread.lineage.relationshipToParent !== "fork") return null;
  return projection.thread.forkedFrom?.type === "run"
    ? projection.thread.forkedFrom.threadId
    : projection.thread.lineage.parentThreadId;
}

/** Related chats can belong to another connected environment. */
export function resolveRelatedThreadRef(
  environmentId: EnvironmentId,
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "subagents"> | null,
  threadId: ThreadId,
): ScopedThreadRef {
  const remoteChild = projection?.subagents.find(
    (subagent) => subagent.childThreadId === threadId && subagent.remote !== undefined,
  );
  const remoteParent =
    projection?.thread.lineage.parentThreadId === threadId
      ? projection.thread.lineage.parentEnvironmentId
      : undefined;
  return {
    environmentId: remoteChild?.remote?.environmentId ?? remoteParent ?? environmentId,
    threadId,
  };
}

function edgeKey(edge: ThreadRelationshipEdge): string {
  return `${edge.sourceThreadId}\u001f${edge.targetThreadId}\u001f${edge.kind}`;
}

/** The parts of a chat its relationship graph is drawn from. */
export type ThreadRelationshipProjection = Pick<
  OrchestrationV2ThreadProjection,
  "subagents" | "contextTransfers"
> & { readonly thread: Pick<OrchestrationV2ThreadProjection["thread"], "id"> };

export const relationshipParentId = (
  thread: Pick<OrchestrationV2ThreadShell, "forkedFrom" | "lineage">,
): ThreadId | null =>
  thread.forkedFrom?.type === "run" ? thread.forkedFrom.threadId : thread.lineage.parentThreadId;

/** Chats this chat's own records name, whichever list or computer they are on. */
export function recordedRelatedThreadIds(
  projection: Pick<OrchestrationV2ThreadProjection, "subagents" | "contextTransfers"> | null,
  parentThreadId: ThreadId | null,
): ReadonlySet<ThreadId> {
  const ids = new Set<ThreadId>(parentThreadId === null ? [] : [parentThreadId]);
  for (const subagent of projection?.subagents ?? []) {
    if (subagent.childThreadId !== null) ids.add(subagent.childThreadId);
    // A workflow's members work for it, not for this chat, yet its row opens their chats.
    for (const agent of subagent.workflow?.agents ?? []) {
      if (agent.childThreadId != null) ids.add(ThreadId.make(agent.childThreadId));
    }
  }
  for (const transfer of projection?.contextTransfers ?? []) {
    ids.add(transfer.sourceThreadId);
    ids.add(transfer.targetThreadId);
  }
  return ids;
}

/**
 * The rows a graph drawn `around` one chat reads: the chat, its parent, its children and the
 * `recorded` ones. The full list holds thousands of others, and they change all the time.
 */
export function threadsRelatedTo<Row>(
  rows: ReadonlyArray<Row>,
  around: ThreadId,
  recorded: ReadonlySet<ThreadId>,
  shellOf: (row: Row) => Pick<OrchestrationV2ThreadShell, "id" | "forkedFrom" | "lineage">,
): ReadonlyArray<Row> {
  const parents = new Set<ThreadId>();
  for (const row of rows) {
    const shell = shellOf(row);
    const parentThreadId = shell.id === around ? relationshipParentId(shell) : null;
    if (parentThreadId !== null) parents.add(parentThreadId);
  }
  return rows.filter((row) => {
    const shell = shellOf(row);
    return (
      shell.id === around ||
      relationshipParentId(shell) === around ||
      parents.has(shell.id) ||
      recorded.has(shell.id)
    );
  });
}

export function deriveThreadRelationshipGraph(input: {
  readonly threads: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly projection: ThreadRelationshipProjection | null;
  /** Keep only the edges of this chat, for a view of its neighbours among thousands of chats. */
  readonly around?: ThreadId;
}): ThreadRelationshipGraph {
  const threadsById = new Map<ThreadId, OrchestrationV2ThreadShell>();
  for (const thread of input.threads) {
    // Callers order shells from most to least authoritative. In particular,
    // live shells precede archived snapshots, which may still contain a stale
    // copy during archive refresh.
    if (!threadsById.has(thread.id)) {
      threadsById.set(thread.id, thread);
    }
  }
  const threads = [...threadsById.values()];
  const nodes = new Map<ThreadId, ThreadRelationshipNode>(
    threads.map((thread) => [thread.id, { threadId: thread.id, thread, missing: false }]),
  );
  const edgesByKey = new Map<string, ThreadRelationshipEdge>();
  const ensureNode = (threadId: ThreadId) => {
    if (!nodes.has(threadId)) {
      nodes.set(threadId, { threadId, thread: null, missing: true });
    }
  };
  const remoteNode = (threadId: ThreadId, environmentId: EnvironmentId) => {
    nodes.set(threadId, { threadId, thread: null, missing: false, environmentId });
  };
  const addEdge = (edge: ThreadRelationshipEdge) => {
    ensureNode(edge.sourceThreadId);
    ensureNode(edge.targetThreadId);
    edgesByKey.set(
      edgeKey(edge),
      edge.kind === "subagent" && edge.status === "rolled_back"
        ? { ...edge, status: "interrupted" }
        : edge,
    );
  };

  for (const thread of threads) {
    const parentThreadId = relationshipParentId(thread);
    if (parentThreadId === null) continue;
    if (
      input.around !== undefined &&
      thread.id !== input.around &&
      // A parent on another computer can have the same id as the local chat.
      (parentThreadId !== input.around || thread.lineage.parentEnvironmentId !== undefined)
    ) {
      continue;
    }
    if (thread.lineage.parentEnvironmentId !== undefined) {
      remoteNode(parentThreadId, thread.lineage.parentEnvironmentId);
    }
    addEdge({
      sourceThreadId: parentThreadId,
      targetThreadId: thread.id,
      kind: thread.lineage.relationshipToParent === "subagent" ? "subagent" : "fork",
      status: shownRunStatus(thread),
    });
  }

  if (input.projection !== null) {
    const ownerThreadId = input.projection.thread.id;
    for (const subagent of input.projection.subagents) {
      if (subagent.childThreadId === null) continue;
      const child =
        subagent.remote === undefined ? threadsById.get(subagent.childThreadId) : undefined;
      if (subagent.remote !== undefined) {
        remoteNode(subagent.childThreadId, subagent.remote.environmentId);
      }
      // The row describes the child conversation, including queued follow-ups
      // and their outcomes. A child without an app run still uses its task, and so
      // does a task still working after its child's turn ended: it waits on background
      // work or tasks of its own, as the parent's waiting bar and the sidebar show.
      const taskStatus = subagent.childActivity?.status ?? subagent.status;
      addEdge({
        sourceThreadId: ownerThreadId,
        targetThreadId: subagent.childThreadId,
        kind: "subagent",
        status:
          child?.activityRunStatus ??
          (isOrchestrationV2WorkActive(taskStatus)
            ? taskStatus
            : child?.latestRunId != null
              ? shownRunStatus(child)
              : subagent.status),
      });
    }
    for (const transfer of input.projection.contextTransfers) {
      if (transfer.sourceThreadId === transfer.targetThreadId) continue;
      addEdge({
        sourceThreadId: transfer.sourceThreadId,
        targetThreadId: transfer.targetThreadId,
        kind: "transfer",
        status: transfer.status,
      });
    }
  }

  return { nodes, edges: [...edgesByKey.values()] };
}

export function relatedThreadIds(
  graph: ThreadRelationshipGraph,
  threadId: ThreadId,
): ReadonlyArray<ThreadId> {
  const ids = new Set<ThreadId>();
  for (const edge of graph.edges) {
    if (edge.sourceThreadId === threadId) ids.add(edge.targetThreadId);
    if (edge.targetThreadId === threadId) ids.add(edge.sourceThreadId);
  }
  return [...ids];
}

export function walkThreadRelationships(
  graph: ThreadRelationshipGraph,
  threadId: ThreadId,
): ReadonlyArray<ThreadRelationshipWalkRow> {
  const visited = new Set<ThreadId>([threadId]);
  const pending: Array<{ readonly threadId: ThreadId; readonly depth: number }> = [
    { threadId, depth: 0 },
  ];
  const rows: ThreadRelationshipWalkRow[] = [];

  for (let index = 0; index < pending.length; index += 1) {
    const current = pending[index];
    if (current === undefined) continue;
    for (const edge of graph.edges) {
      const relatedId =
        edge.sourceThreadId === current.threadId
          ? edge.targetThreadId
          : edge.targetThreadId === current.threadId
            ? edge.sourceThreadId
            : null;
      if (relatedId === null || visited.has(relatedId)) continue;
      visited.add(relatedId);
      const depth = current.depth + 1;
      rows.push({ threadId: relatedId, fromThreadId: current.threadId, depth, edge });
      pending.push({ threadId: relatedId, depth });
    }
  }

  return rows;
}

export function immediateThreadRelationships(
  graph: ThreadRelationshipGraph,
  threadId: ThreadId,
): ReadonlyArray<ThreadRelationshipWalkRow> {
  const visited = new Set<ThreadId>();
  const rows: ThreadRelationshipWalkRow[] = [];

  for (const edge of graph.edges) {
    const relatedId =
      edge.sourceThreadId === threadId
        ? edge.targetThreadId
        : edge.targetThreadId === threadId
          ? edge.sourceThreadId
          : null;
    if (relatedId === null || visited.has(relatedId)) continue;
    visited.add(relatedId);
    rows.push({ threadId: relatedId, fromThreadId: threadId, depth: 1, edge });
  }

  return rows;
}

/**
 * Drops rows for chats that no longer exist. A deleted chat (a discarded fork, say)
 * has nothing to open and only its id for a name. `hasRecord` keeps a subagent
 * whose record still holds its title and result.
 */
export function reachableThreadRelationshipRows<Row extends { readonly threadId: ThreadId }>(
  graph: ThreadRelationshipGraph,
  rows: ReadonlyArray<Row>,
  hasRecord: (threadId: ThreadId) => boolean,
): ReadonlyArray<Row> {
  return rows.filter(
    (row) => graph.nodes.get(row.threadId)?.missing !== true || hasRecord(row.threadId),
  );
}

/** True when `edge` reaches `currentThreadId` from its parent or owning agent. */
export function isParentThreadRelationship(
  edge: ThreadRelationshipEdge,
  currentThreadId: ThreadId,
): boolean {
  return edge.kind !== "transfer" && edge.targetThreadId === currentThreadId;
}

/**
 * An incoming parent row shows its own activity, not the child's edge status.
 * Work that will wake it (its subagents, timers) reads as waiting, as on its chat row.
 */
export function threadRelationshipRowStatus(
  graph: ThreadRelationshipGraph,
  row: Pick<ThreadRelationshipWalkRow, "threadId" | "edge">,
): string | null {
  if (row.edge.kind === "transfer" || row.threadId === row.edge.targetThreadId) {
    return row.edge.status;
  }
  const thread = graph.nodes.get(row.threadId)?.thread;
  if (
    thread != null &&
    thread.status !== "failed" &&
    backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? [])
  ) {
    return "waiting";
  }
  return thread == null ? null : shownRunStatus(thread);
}

function threadCreatedAtMillis(node: ThreadRelationshipNode | undefined): number | null {
  // `createdAt` is typed as a DateTime, but the value reaches here from a
  // decoded shell that may be missing (a related thread we have no shell for).
  const createdAt: unknown = node?.thread?.createdAt;
  if (!DateTime.isDateTime(createdAt)) return null;
  const millis = DateTime.toEpochMillis(createdAt);
  return Number.isFinite(millis) ? millis : null;
}

/**
 * Orders the web thread-details Lineage rows for display.
 *
 * Web-specific by design: the panel pins the parent row first and a distinct
 * merge-back target second so their actions stay where the user expects, and
 * only then falls back to newest-created-first. Mobile does not share that
 * exception, so this is not the canonical relationship order and should not be
 * reused as one.
 *
 * Ordering below the pins is `createdAt` descending, which is immutable, so
 * rows never move when messages or status changes arrive on a related thread.
 * Threads whose shell is missing (or whose `createdAt` did not decode) sink to
 * the bottom. Ties break by thread id ascending so the order is total.
 */
export function orderWebThreadLineageRows(input: {
  readonly graph: ThreadRelationshipGraph;
  readonly rows: ReadonlyArray<ThreadRelationshipWalkRow>;
  readonly currentThreadId: ThreadId;
  readonly mergeTargetThreadId: ThreadId | null;
}): ReadonlyArray<ThreadRelationshipWalkRow> {
  const pinRank = (row: ThreadRelationshipWalkRow): number => {
    if (isParentThreadRelationship(row.edge, input.currentThreadId)) return 0;
    if (row.threadId === input.mergeTargetThreadId) return 1;
    return 2;
  };

  // A lead chat has thousands of rows, so each one's keys are read once, not per comparison.
  return input.rows
    .map((row) => ({
      row,
      rank: pinRank(row),
      createdAt: threadCreatedAtMillis(input.graph.nodes.get(row.threadId)),
    }))
    .sort((left, right) => {
      if (left.rank !== right.rank) return left.rank - right.rank;
      if (left.createdAt !== right.createdAt) {
        if (left.createdAt === null) return 1;
        if (right.createdAt === null) return -1;
        return right.createdAt - left.createdAt;
      }
      const [leftId, rightId] = [left.row.threadId, right.row.threadId];
      return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
    })
    .map(({ row }) => row);
}
