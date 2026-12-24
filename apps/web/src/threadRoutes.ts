import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentShellStatus } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import type { DraftId } from "./composerDraftStore";

export type ThreadRouteTarget =
  | {
      kind: "server";
      threadRef: ScopedThreadRef;
    }
  | {
      kind: "draft";
      draftId: DraftId;
    };

export function sameThreadRouteTarget(left: ThreadRouteTarget, right: ThreadRouteTarget): boolean {
  if (left.kind === "draft") return right.kind === "draft" && left.draftId === right.draftId;
  return (
    right.kind === "server" &&
    left.threadRef.environmentId === right.threadRef.environmentId &&
    left.threadRef.threadId === right.threadRef.threadId
  );
}

type DraftThreadRouteState = {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  promotedTo?: ScopedThreadRef | null;
};

export type ThreadRouteRenderState = "loading" | "ready" | "missing";

export function isThreadRouteSnapshotAuthoritative(
  status: EnvironmentShellStatus | undefined,
): boolean {
  return status === "live";
}

export function resolveThreadRouteRenderState(input: {
  bootstrapComplete: boolean;
  serverThreadExists: boolean;
  serverThreadDeleted: boolean;
  draftThreadExists: boolean;
}): ThreadRouteRenderState {
  if (input.draftThreadExists || (input.serverThreadExists && !input.serverThreadDeleted)) {
    return "ready";
  }
  if (!input.bootstrapComplete) {
    return "loading";
  }
  return "missing";
}

export function buildThreadRouteParams(ref: ScopedThreadRef): {
  environmentId: EnvironmentId;
  threadId: ThreadId;
} {
  return {
    environmentId: ref.environmentId,
    threadId: ref.threadId,
  };
}

export function buildDraftThreadRouteParams(draftId: DraftId): {
  draftId: DraftId;
} {
  return { draftId };
}

type ServerThreadRouteTarget = Extract<ThreadRouteTarget, { kind: "server" }>;
type DraftThreadRouteTarget = Extract<ThreadRouteTarget, { kind: "draft" }>;

const serverTargets = new Map<string, ServerThreadRouteTarget>();
const draftTargets = new Map<string, DraftThreadRouteTarget>();

/**
 * One object per chat. The sidebar and the chat read the route on every render, and a new object
 * each time would redo everything built from it whenever any chat makes progress.
 */
function serverThreadRouteTarget(environmentId: string, threadId: string): ServerThreadRouteTarget {
  const key = `${environmentId}:${threadId}`;
  let target = serverTargets.get(key);
  if (target === undefined) {
    target = {
      kind: "server",
      threadRef: scopeThreadRef(environmentId as EnvironmentId, threadId as ThreadId),
    };
    serverTargets.set(key, target);
  }
  return target;
}

/** The same object every time for the same chat. */
export function resolveThreadRouteRef(
  params: Partial<Record<"environmentId" | "threadId", string | undefined>>,
): ScopedThreadRef | null {
  if (!params.environmentId || !params.threadId) {
    return null;
  }

  return serverThreadRouteTarget(params.environmentId, params.threadId).threadRef;
}

/** The same object every time for the same chat. */
export function resolveThreadRouteTarget(
  params: Partial<Record<"environmentId" | "threadId" | "draftId", string | undefined>>,
): ThreadRouteTarget | null {
  if (params.environmentId && params.threadId) {
    return serverThreadRouteTarget(params.environmentId, params.threadId);
  }

  if (!params.draftId) {
    return null;
  }

  let target = draftTargets.get(params.draftId);
  if (target === undefined) {
    target = { kind: "draft", draftId: params.draftId as DraftId };
    draftTargets.set(params.draftId, target);
  }
  return target;
}

/**
 * Resolves the thread represented by either a canonical thread route or a
 * draft route whose promotion to a server thread has been recorded.
 */
export function resolveActiveThreadRouteRef(
  target: ThreadRouteTarget | null,
  draftThread: DraftThreadRouteState | null,
): ScopedThreadRef | null {
  if (target?.kind === "server") {
    return target.threadRef;
  }
  if (target?.kind !== "draft" || !draftThread?.promotedTo) {
    return null;
  }
  return draftThread.promotedTo;
}
