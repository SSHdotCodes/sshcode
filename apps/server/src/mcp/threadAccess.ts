import type {
  ProjectionRecordField,
  ProjectionRecordFilter,
} from "../orchestration-v2/ProjectionStore.ts";
import {
  CommandId,
  OrchestratorMcpFailure,
  type ProjectId,
  type ProviderInteractionMode,
  type RuntimeMode,
  ThreadId,
  type OrchestratorMcpThreadReference,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import {
  LINK_PEER_WRITE_DENIED,
  LINK_SUBAGENT_DENIED,
  linkById,
  linksOf,
} from "../orchestration-v2/ThreadLinks.ts";
import { shortLinkId } from "@t3tools/provider-core/server/linkedPeerText";
import * as Effect from "effect/Effect";

import type { OrchestratorV2Error } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { resolveTaskReference } from "../orchestration-v2/taskReference.ts";
import * as OrchestrationMcp from "./delegationModes.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";

export const UNKNOWN_PROJECT_MESSAGE =
  "Unknown project. Omit projectId to start a chat with no project, or call t3_project_list.";

export const unavailable = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "The operation could not be completed.",
  });

/** Decider string rejections are public; wrapped storage and hydration causes are not. */
export const dispatchFailure = (
  error: OrchestratorV2Error | ThreadManagement.ThreadManagementProviderInstanceDisabledError,
) =>
  error._tag === "ThreadManagementProviderInstanceDisabledError"
    ? new OrchestratorMcpFailure({ code: "invalid_request", message: error.message })
    : (error._tag === "OrchestratorDispatchError" ||
          error._tag === "OrchestratorCommandRejectedError") &&
        typeof error.cause === "string" &&
        error.cause.length > 0
      ? new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: Array.from(error.cause).slice(0, 1000).join(""),
        })
      : unavailable();

/**
 * The most a caller may hand to the threads it targets. A thread caller is
 * capped by its own thread's modes; an OAuth client by the ceiling chosen
 * when it was approved.
 */
export interface CallerLimits {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

export interface Caller {
  readonly scope: McpInvocationContext.McpInvocationScope;
  readonly threads: ThreadManagement.ThreadManagementService["Service"];
  /** The calling thread, absent for a client signed in from outside T3. */
  readonly caller: OrchestrationV2ThreadShell | undefined;
  readonly limits: CallerLimits;
}

/**
 * Resolve a caller-owned delegated task handle to the child's thread, or the short id Link
 * notes show for the caller's linked chat to that chat. Unknown input is unchanged.
 */
export const resolveTaskThreadReference = Effect.fn("mcp.resolveTaskThreadReference")(function* (
  threads: ThreadManagement.ThreadManagementService["Service"],
  parentThreadId: ThreadId | undefined,
  reference: OrchestratorMcpThreadReference,
) {
  const threadId = ThreadId.make(reference);
  const shell = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
  if (shell !== null && shell.deletedAt === null) return threadId;
  if (parentThreadId === undefined || parentThreadId === threadId) return threadId;
  const parent = yield* threads
    .getThreadRecords(parentThreadId, ["subagents"])
    .pipe(Effect.mapError(unavailable));
  const task = resolveTaskReference(
    parent.subagents.filter((candidate) => candidate.origin === "app_owned"),
    reference,
  );
  if (task !== undefined) return task.childThreadId ?? threadId;
  const shortId = /^\[?([a-zA-Z0-9:_-]{1,12})\]?$/u.exec(reference)?.[1];
  // Only a linked caller has a short id to resolve; the hint is in memory.
  if (shortId === undefined || !(yield* threads.mayHaveThreadLink(parentThreadId))) return threadId;
  const caller = yield* threads.getThreadShell(parentThreadId).pipe(Effect.mapError(unavailable));
  return (
    linksOf(caller)
      .flatMap((link) => link.memberIds)
      .find((id) => id !== parentThreadId && shortLinkId(id) === shortId) ?? threadId
  );
});

type LinkNode = Pick<OrchestrationV2ThreadShell, "id" | "threadLink" | "threadLinks" | "lineage">;

/**
 * Only the linked chat itself reads, waits on, lists or sends to its linked chat; its subagents
 * report to it as always.
 */
export const refuseLinkedSubagentPeer = Effect.fn("mcp.refuseLinkedSubagentPeer")(function* (
  threads: Pick<
    ThreadManagement.ThreadManagementService["Service"],
    "getThreadShell" | "mayHaveThreadLink"
  >,
  caller: LinkNode | undefined,
  targetId: ThreadId,
) {
  if (caller === undefined || linksOf(caller).length > 0 || caller.id === targetId) return;
  const owner = yield* linkOwner(threads, caller);
  if ((yield* peerSideOf(threads, owner, targetId)) !== undefined)
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: LINK_SUBAGENT_DENIED,
    });
});

/**
 * The linked peer when `targetId` is that peer or anywhere in its subagent tree: across a link
 * the other side's whole tree counts as the peer. Reads only for a caller in a linked tree.
 */
export const peerSideOf = Effect.fn("mcp.peerSideOf")(function* (
  threads: Pick<
    ThreadManagement.ThreadManagementService["Service"],
    "getThreadShell" | "mayHaveThreadLink"
  >,
  owner: LinkNode | undefined,
  targetId: ThreadId,
) {
  const links = linksOf(owner);
  if (owner === undefined || links.length === 0 || targetId === owner.id) return undefined;
  if (links.some((link) => link.memberIds.includes(targetId))) return targetId;
  const target = yield* threads.getThreadShell(targetId).pipe(Effect.mapError(unavailable));
  const side = target === null ? undefined : yield* linkOwner(threads, target);
  return side !== undefined &&
    side.id !== owner.id &&
    links.some((link) => linkById(side, link.id) !== undefined)
    ? side.id
    : undefined;
});

/**
 * A link grants nothing on the peer's scheduled tasks: neither the linked chat nor its subagents
 * change, delete or run a task bound to the linked chat or anything in its tree.
 */
export const refuseLinkedPeerTask = Effect.fn("mcp.refuseLinkedPeerTask")(function* (
  threads: Pick<
    ThreadManagement.ThreadManagementService["Service"],
    "getThreadShell" | "mayHaveThreadLink"
  >,
  caller: LinkNode | undefined,
  taskThreadId: ThreadId | null,
) {
  if (caller === undefined || taskThreadId === null || taskThreadId === caller.id) return;
  const owner = yield* linkOwner(threads, caller);
  if ((yield* peerSideOf(threads, owner, taskThreadId)) !== undefined)
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: LINK_PEER_WRITE_DENIED,
    });
});

/**
 * The linked chat whose link limits bind `thread`: itself when linked, else the nearest linked
 * ancestor of a subagent, at any depth. Reads only while some chat may be linked.
 */
export const linkOwner = Effect.fn("mcp.linkOwner")(function* (
  threads: Pick<
    ThreadManagement.ThreadManagementService["Service"],
    "getThreadShell" | "mayHaveThreadLink"
  >,
  thread: LinkNode | undefined,
) {
  if (thread === undefined) return undefined;
  const cache = yield* LinkOwnerCache;
  if (cache?.has(thread.id)) return cache.get(thread.id);
  const owner = yield* walkLinkOwner(threads, thread);
  cache?.set(thread.id, owner);
  return owner;
});

/** One tool call's `linkOwner` answers, so each thread is walked once per call. */
export const LinkOwnerCache = Context.Reference<Map<ThreadId, LinkNode | undefined> | undefined>(
  "t3/mcp/threadAccess/LinkOwnerCache",
  { defaultValue: () => undefined },
);

const walkLinkOwner = Effect.fnUntraced(function* (
  threads: Pick<
    ThreadManagement.ThreadManagementService["Service"],
    "getThreadShell" | "mayHaveThreadLink"
  >,
  thread: LinkNode,
) {
  let current: LinkNode | undefined = thread;
  for (let depth = 0; current !== undefined && depth < 64; depth++) {
    if (linksOf(current).length > 0) return current;
    const {
      parentThreadId,
      parentEnvironmentId,
      relationshipToParent,
      rootThreadId,
    }: LinkNode["lineage"] = current.lineage;
    if (relationshipToParent !== "subagent" || parentThreadId === null) return undefined;
    if (parentEnvironmentId !== undefined) return undefined;
    // A parent that is its own root heads the tree; the in-memory hint settles it.
    if (parentThreadId === rootThreadId && !(yield* threads.mayHaveThreadLink(parentThreadId)))
      return undefined;
    if (!(yield* threads.mayHaveThreadLink())) return undefined;
    current =
      (yield* threads.getThreadShell(parentThreadId).pipe(Effect.mapError(unavailable))) ??
      undefined;
  }
  return undefined;
});

export const readCaller = Effect.fn("mcp.readCaller")(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (!scope.capabilities.has("orchestration")) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "This credential cannot control threads.",
    });
  }
  return yield* loadCaller();
});

/**
 * The caller and its limits, whichever tools its credential grants. Tools
 * check their own capability; `McpToolAccess` uses this for every tool.
 */
export const loadCaller = Effect.fn("mcp.loadCaller")(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const threads = yield* ThreadManagement.ThreadManagementService;
  if (scope.thread === undefined) {
    return {
      scope,
      threads,
      caller: undefined,
      limits: {
        runtimeMode: McpInvocationContext.clientRuntimeModeCeiling(scope.client),
        interactionMode: "default",
      },
    } satisfies Caller;
  }
  const caller = yield* threads
    .getThreadShell(scope.thread.threadId)
    .pipe(Effect.mapError(unavailable));
  if (caller === null || caller.deletedAt !== null) {
    return yield* new OrchestratorMcpFailure({
      code: "thread_not_found",
      message: "The calling thread was not found.",
    });
  }
  return {
    scope,
    threads,
    caller,
    limits: { runtimeMode: caller.runtimeMode, interactionMode: caller.interactionMode },
  } satisfies Caller;
});

/**
 * A caller may change another thread only if that thread runs within the
 * caller's own modes. Its own thread is always within them.
 */
export const assertTargetWithinLimits = (
  limits: CallerLimits,
  target: Pick<OrchestrationV2ThreadShell, "id" | "runtimeMode" | "interactionMode">,
) =>
  OrchestrationMcp.resolveRuntimeMode(limits.runtimeMode, target.runtimeMode).pipe(
    Effect.andThen(
      OrchestrationMcp.resolveInteractionMode(limits.interactionMode, target.interactionMode),
    ),
    Effect.asVoid,
    // The resolvers word their refusal for a child task; say what blocks this thread instead.
    Effect.mapError(
      (error) =>
        new OrchestratorMcpFailure({
          code: error.code,
          message: `Thread "${target.id}" runs in ${target.runtimeMode}/${target.interactionMode}, above this caller's ${limits.runtimeMode}/${limits.interactionMode} limit. This call does not create an approval request. Have the user act directly in the target thread.`,
        }),
    ),
  );

/**
 * A thread caller acts only while it owns a live run of a thread that is not
 * archived, so a provider token that outlived its session cannot act. An
 * OAuth client has no run; its session and ceiling are its authority.
 */
export function assertLiveCaller({ caller, scope }: Caller) {
  if (caller === undefined) return Effect.void;
  return caller.archivedAt !== null ||
    caller.activeRunId === null ||
    caller.providerInstanceId !== scope.thread?.providerInstanceId
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "parent_not_active",
          message: "The calling provider no longer owns an active thread run.",
        }),
      )
    : Effect.void;
}

/**
 * Actions that change the environment itself (projects, preferences) need full
 * access: a thread caller in full-access/default mode, or a client approved
 * with a full-access ceiling.
 */
export const assertFullAccess = (context: Caller, message: string) =>
  context.limits.runtimeMode === "full-access" && context.limits.interactionMode === "default"
    ? Effect.void
    : Effect.fail(new OrchestratorMcpFailure({ code: "capability_denied", message }));

/** A target project: the one passed, else the calling thread's. */
export const resolveProjectId = (context: Caller, projectId: ProjectId | undefined) =>
  projectId !== undefined
    ? Effect.succeed(projectId)
    : context.caller !== undefined
      ? Effect.succeed(context.caller.projectId)
      : Effect.fail(
          new OrchestratorMcpFailure({
            code: "target_required",
            message: "Pass projectId: this MCP client is not running inside a SSHCode thread.",
          }),
        );

/** A target thread: the one passed, else the calling thread. */
const resolveThreadId = (context: Caller, threadId: OrchestratorMcpThreadReference | undefined) =>
  threadId !== undefined
    ? Effect.succeed(threadId)
    : context.caller !== undefined
      ? Effect.succeed(context.caller.id)
      : Effect.fail(
          new OrchestratorMcpFailure({
            code: "target_required",
            message: "Pass threadId: this MCP client is not running inside a SSHCode thread.",
          }),
        );

/** Load a target thread anywhere in the environment; an omitted id means the calling thread. */
export const readThread = Effect.fn("mcp.readThread")(function* <
  K extends ProjectionRecordField = never,
>(
  threadId?: OrchestratorMcpThreadReference,
  fields: ReadonlyArray<K> = [],
  filter: ProjectionRecordFilter = { turnItemTypes: ["user_input_request"] },
) {
  const context = yield* readCaller();
  const requestedTargetId = yield* resolveThreadId(context, threadId);
  const targetId = yield* resolveTaskThreadReference(
    context.threads,
    context.caller?.id,
    requestedTargetId,
  );
  yield* refuseLinkedSubagentPeer(context.threads, context.caller, targetId);
  const shell = yield* context.threads.getThreadShell(targetId).pipe(Effect.mapError(unavailable));
  if (shell === null || shell.deletedAt !== null) {
    return yield* new OrchestratorMcpFailure({
      code: "thread_not_found",
      message: "The thread was not found.",
    });
  }
  const projection = yield* context.threads
    .getProjectThreadRecords({ projectId: shell.projectId, threadId: targetId }, fields, filter)
    .pipe(
      Effect.mapError((error) =>
        error._tag === "ThreadManagementThreadNotFoundError"
          ? new OrchestratorMcpFailure({
              code: "thread_not_found",
              message: "The thread was not found.",
            })
          : unavailable(),
      ),
    );
  return { ...context, projection };
});

export const newCommandId = Effect.fn("mcp.newCommandId")(function* () {
  const crypto = yield* Crypto.Crypto;
  return CommandId.make(`mcp:${yield* crypto.randomUUIDv4().pipe(Effect.orDie)}`);
});
