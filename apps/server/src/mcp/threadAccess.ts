import type {
  ProjectionRecordField,
  ProjectionRecordFilter,
} from "../orchestration-v2/ProjectionStore.ts";
import {
  CommandId,
  EnvironmentId,
  type MessageId,
  OrchestratorMcpFailure,
  type ProjectId,
  type ProviderInteractionMode,
  type RunId,
  type RuntimeMode,
  ThreadId,
  type OrchestratorMcpThreadReference,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import { isKnownBotThread } from "@t3tools/provider-core/server/orchestrationInstructions";
import {
  attachedLinkTargets,
  LINK_PEER_WRITE_DENIED,
  LINK_SUBAGENT_DENIED,
  bindingLinksOf,
  LINK_REMOTE_SEND_ONLY,
  linkById,
  linksOf,
  remoteLinkNamed,
} from "../orchestration-v2/ThreadLinks.ts";
import { shortLinkId } from "@t3tools/provider-core/server/linkedPeerText";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  type CallerAttachmentAccess,
  treeAttachmentThreadIds,
} from "../assets/LocalFileAttachments.ts";
import type { OrchestratorV2Error } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { resolveTaskReference } from "../orchestration-v2/taskReference.ts";
import {
  type DispatchModes,
  exceededDispatchModeLimit,
} from "../orchestration-v2/DispatchModeLimit.ts";
import { BOT_THREAD_ID_PREFIX } from "../orchestration-v2/ThreadSearch.ts";
import * as OrchestrationMcp from "./delegationModes.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";

export const UNKNOWN_PROJECT_MESSAGE =
  "Unknown project. Omit projectId to start a chat with no project, or call t3_project_list.";

export const LINKED_THREAD_DENIED = "A linked chat can only reach chats in its own tree.";

/** The same refusal for a send the owner could allow (see `requireOwnerAttachedChat`). */
export const LINKED_SEND_DENIED = `${LINKED_THREAD_DENIED} The user can attach that chat in their message.`;

/** The only answer when the attached chat itself is why: which reason it was stays with its owner. */
export const ATTACHED_CHAT_CLOSED =
  "The attached chat can’t take a message right now. Tell the user.";

export const LINKED_CREATE_THREAD_DENIED =
  "A linked chat cannot create chats outside its own tree.";

export const LINKED_SCHEDULED_TASK_DENIED =
  "A linked chat can only see, create, or change scheduled tasks bound to its own tree.";

export const LINKED_WEBHOOK_DENIED = "A linked chat cannot create webhook scheduled tasks.";

/** For a call from a turn that is over, or that another account or model has taken over. */
export const TURN_ENDED = "Your turn has ended, so this can't run now. Do it in your next turn.";

/** A pasted message in the id field should not come back in the tool error. */
export const missingChat = (id?: string) =>
  new OrchestratorMcpFailure({
    code: "thread_not_found",
    message: `No ${id !== undefined && id.length <= 80 ? `chat "${id}"` : "such chat"}. Use a threadId from t3_thread_list or your own subagent's taskId.`,
  });

export const unavailable = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "SSHCode could not do this. Check whether it took effect, then try once more.",
  });

/** A message can commit before dispatch returns or the run can be read back. */
export const sendFailure = (
  threads: Pick<ThreadManagement.ThreadManagementServiceShape, "hasReceipt">,
  commandId: CommandId,
  error: OrchestratorV2Error | ThreadManagement.ThreadManagementError,
  otherwise: OrchestratorMcpFailure,
  options?:
    | string
    | {
        readonly threadId?: ThreadId;
        readonly retryWith?: string;
        readonly alreadyAcceptedBefore?: boolean;
      },
) =>
  Effect.gen(function* () {
    if (
      error._tag !== "ThreadManagementProjectionLoadError" &&
      error._tag !== "ThreadManagementDurableRunProjectionError" &&
      error._tag !== "ThreadManagementThreadNotFoundError" &&
      error._tag !== "OrchestratorDispatchError"
    )
      return yield* otherwise;
    const opts = typeof options === "string" ? { retryWith: options } : options;
    if (opts?.alreadyAcceptedBefore === true) {
      return yield* new OrchestratorMcpFailure({
        code: "orchestration_error",
        message:
          "This clientRequestId was already accepted earlier; could not verify your message. Check t3_thread_read before resending.",
      });
    }
    const accepted =
      error._tag === "ThreadManagementDurableRunProjectionError" ||
      (yield* threads.hasReceipt(commandId, {
        acceptedOnly: true,
        ...(opts?.threadId === undefined ? {} : { threadId: opts.threadId }),
      }));
    if (accepted) {
      return yield* new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "Send accepted. Check t3_thread_read for its status.",
      });
    }
    if (
      error._tag === "ThreadManagementThreadNotFoundError" ||
      (error._tag === "OrchestratorDispatchError" &&
        typeof error.cause === "string" &&
        error.cause.length > 0)
    )
      return yield* otherwise;
    const retryWith = opts?.retryWith;
    return yield* new OrchestratorMcpFailure({
      code: "orchestration_error",
      message:
        retryWith === undefined
          ? "Send unconfirmed. Check t3_thread_read before resending."
          : `Send unconfirmed. Retry only with ${retryWith}.`,
    });
  });

/** Decider string rejections are public; wrapped storage and hydration causes are not. */
export const dispatchFailure = (
  error: OrchestratorV2Error | ThreadManagement.ThreadManagementProviderInstanceDisabledError,
) =>
  error._tag === "OrchestratorSteerBlockedByQuestionError"
    ? new OrchestratorMcpFailure({ code: "thread_not_sendable", message: error.message })
    : error._tag === "ThreadManagementProviderInstanceDisabledError"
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
 * Extracts a canonical thread id (and optional environment id) from SSHCode-formatted
 * references agents copy from prompts: `thread_<id>`, `t3-context://v1/thread/...`,
 * `t3-thread://v1/<id>`, or `http(s)://<host>/<environmentId>/<threadId>`.
 */
export function parseThreadReference(reference: string): {
  readonly threadId: string;
  readonly environmentId?: string;
} {
  const trimmed = reference.trim();
  const contextMatch = /^t3-context:\/\/v1\/thread\/(.+)$/u.exec(trimmed);
  if (contextMatch !== null) {
    const raw = contextMatch[1]!.split(/[?#]/u)[0]!;
    let decoded = raw;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      // Keep raw if percent-encoding is malformed.
    }
    const stripped =
      decoded.startsWith("thread_") && decoded.length > 7 ? decoded.slice(7) : decoded;
    const candidate = stripped.trim();
    return { threadId: candidate.length > 0 ? candidate : trimmed };
  }
  const threadUriMatch = /^t3-thread:\/\/v1\/(.+)$/u.exec(trimmed);
  if (threadUriMatch !== null) {
    const raw = threadUriMatch[1]!.split(/[?#]/u)[0]!;
    let decoded = raw;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      // Keep raw if percent-encoding is malformed.
    }
    const candidate = decoded.trim();
    return { threadId: candidate.length > 0 ? candidate : trimmed };
  }
  if (/^https?:\/\//iu.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      const segments = url.pathname.split("/").filter(Boolean);
      if (segments.length === 2) {
        const envSeg = decodeURIComponent(segments[0]!).trim();
        const threadSeg = decodeURIComponent(segments[1]!);
        const stripped =
          threadSeg.startsWith("thread_") && threadSeg.length > 7 ? threadSeg.slice(7) : threadSeg;
        const candidate = stripped.trim();
        if (envSeg.length > 0 && candidate.length > 0) {
          return {
            threadId: candidate,
            environmentId: envSeg,
          };
        }
      }
    } catch {
      // Malformed URL falls through unchanged.
    }
  }
  if (trimmed.startsWith("thread_") && trimmed.length > 7) {
    const candidate = trimmed.slice(7).trim();
    if (candidate.length > 0) {
      return { threadId: candidate };
    }
  }
  return { threadId: trimmed };
}

/**
 * Resolve a caller-owned delegated task handle to the child's thread, or the short id Link
 * notes show for the caller's linked chat to that chat. The address of a chat resolves when it is
 * on `here`, this computer. Unknown input is unchanged.
 */
export const resolveTaskThreadReference = Effect.fn("mcp.resolveTaskThreadReference")(function* (
  threads: ThreadManagement.ThreadManagementService["Service"],
  parentThreadId: ThreadId | undefined,
  reference: OrchestratorMcpThreadReference,
  here?: EnvironmentId,
) {
  const threadId = ThreadId.make(reference);
  const shell = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
  if (shell !== null && shell.deletedAt === null) return threadId;
  const parsed = parseThreadReference(reference);
  if (
    (parsed.environmentId === undefined || parsed.environmentId === here) &&
    parsed.threadId !== reference &&
    parsed.threadId.trim().length > 0
  ) {
    const normalizedId = ThreadId.make(parsed.threadId);
    const normalizedShell = yield* threads
      .getThreadShell(normalizedId)
      .pipe(Effect.mapError(unavailable));
    if (normalizedShell !== null && normalizedShell.deletedAt === null) return normalizedId;
  }
  if (parentThreadId === undefined || parentThreadId === threadId) return threadId;
  const own = yield* threads.getOwnSubagentIds(parentThreadId).pipe(Effect.mapError(unavailable));
  const task =
    resolveTaskReference(own, reference) ??
    (parsed.threadId === reference ? undefined : resolveTaskReference(own, parsed.threadId));
  if (task !== undefined) return task.childThreadId ?? threadId;
  const shortId = /^\[?([a-zA-Z0-9:_-]{1,12})\]?$/u.exec(reference)?.[1];
  // Only a linked caller has a short id to resolve; the hint is in memory.
  if (!(yield* threads.mayHaveThreadLink(parentThreadId))) return threadId;
  const caller = yield* threads.getThreadShell(parentThreadId).pipe(Effect.mapError(unavailable));
  // A send never comes here with one; every other tool ends at the other computer's door.
  if (remoteLinkNamed(caller, reference) !== undefined)
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: LINK_REMOTE_SEND_ONLY,
    });
  if (shortId === undefined) return threadId;
  return (
    linksOf(caller)
      .flatMap((link) => link.memberIds)
      .find((id) => id !== parentThreadId && shortLinkId(id) === shortId) ?? threadId
  );
});

type LinkNode = Pick<OrchestrationV2ThreadShell, "id" | "threadLink" | "threadLinks" | "lineage">;
type AncestorLinkNode = LinkNode & { readonly deletedAt?: unknown };

const ownLineageNodeReader = <E>(threads: {
  readonly getThreadLineageNode?: (threadId: ThreadId) => Effect.Effect<AncestorLinkNode | null, E>;
}): ((threadId: ThreadId) => Effect.Effect<AncestorLinkNode | null, E>) | undefined =>
  Object.hasOwn(threads, "getThreadLineageNode") &&
  typeof threads.getThreadLineageNode === "function"
    ? threads.getThreadLineageNode
    : undefined;

export const hasLocalThreadAncestry = Effect.fnUntraced(function* <E>(
  threads: {
    readonly getThreadShell: (threadId: ThreadId) => Effect.Effect<AncestorLinkNode | null, E>;
    readonly getThreadLineageNode?: (
      threadId: ThreadId,
    ) => Effect.Effect<AncestorLinkNode | null, E>;
  },
  caller: LinkNode,
) {
  const readNode = ownLineageNodeReader(threads) ?? threads.getThreadShell;
  let current = caller;
  for (let depth = 0; depth < 64; depth++) {
    const { parentThreadId, parentEnvironmentId } = current.lineage;
    if (parentEnvironmentId !== undefined) return false;
    if (parentThreadId === null) return true;
    const parent = yield* readNode(parentThreadId).pipe(Effect.option);
    if (Option.isNone(parent) || parent.value === null) return false;
    current = parent.value;
  }
  return false;
});

export type CallerThreadAccess =
  | { readonly restricted: false }
  | {
      readonly restricted: true;
      readonly allowedAncestors: ReadonlySet<ThreadId>;
      readonly localLinkPeerIds: ReadonlySet<ThreadId>;
    };

/** A link restricts its chat and its local subagent descendants. */
export const callerThreadAccess = Effect.fn("mcp.callerThreadAccess")(function* <E>(
  threads: {
    readonly getThreadShell: (threadId: ThreadId) => Effect.Effect<AncestorLinkNode | null, E>;
    readonly getThreadLineageNode?: (
      threadId: ThreadId,
    ) => Effect.Effect<AncestorLinkNode | null, E>;
    readonly mayHaveThreadLink: (threadId?: ThreadId) => Effect.Effect<boolean>;
  },
  caller: LinkNode | undefined,
): Effect.fn.Return<CallerThreadAccess> {
  if (caller === undefined) return { restricted: false };
  const now = yield* Clock.currentTimeMillis;
  let current: LinkNode = caller;
  let viaSubagents = true;
  const subagentAncestors: ThreadId[] = [];
  let bound = false;
  let brokenAncestor = false;
  for (let depth = 0; depth < 64; depth++) {
    if (viaSubagents && bindingLinksOf(current, now).length > 0) {
      bound = true;
      break;
    }
    const { parentThreadId, parentEnvironmentId, relationshipToParent, rootThreadId } =
      current.lineage;
    if (parentThreadId === null || parentEnvironmentId !== undefined) break;
    viaSubagents &&= relationshipToParent === "subagent";
    const linkAbove =
      viaSubagents &&
      (yield* threads.mayHaveThreadLink(
        parentThreadId === rootThreadId ? parentThreadId : undefined,
      ));
    if (!linkAbove) break;
    const readNode = ownLineageNodeReader(threads) ?? threads.getThreadShell;
    const above = yield* readNode(parentThreadId).pipe(Effect.option);
    if (Option.isNone(above) || above.value === null) {
      bound = true;
      brokenAncestor = true;
      break;
    }
    if (viaSubagents && above.value.deletedAt == null) subagentAncestors.push(above.value.id);
    current = above.value;
    if (depth === 63) {
      bound = true;
      brokenAncestor = true;
    }
  }
  if (!bound) return { restricted: false };
  const localLinkPeerIds = new Set<ThreadId>(
    linksOf(caller).flatMap((link) =>
      link.remote === undefined ? link.memberIds.filter((id) => id !== caller.id) : [],
    ),
  );
  return {
    restricted: true,
    allowedAncestors: brokenAncestor ? new Set<ThreadId>() : new Set(subagentAncestors),
    localLinkPeerIds,
  };
});

/** Skip reading the caller when the server has no links. */
export const callerThreadAccessById = Effect.fn("mcp.callerThreadAccessById")(function* <E>(
  threads: {
    readonly getThreadShell: (threadId: ThreadId) => Effect.Effect<AncestorLinkNode | null, E>;
    readonly getThreadLineageNode?: (
      threadId: ThreadId,
    ) => Effect.Effect<AncestorLinkNode | null, E>;
    readonly mayHaveThreadLink: (threadId?: ThreadId) => Effect.Effect<boolean>;
  },
  threadId: ThreadId | undefined,
): Effect.fn.Return<CallerThreadAccess, OrchestratorMcpFailure> {
  if (threadId === undefined) return { restricted: false };
  if (!(yield* threads.mayHaveThreadLink())) {
    return { restricted: false };
  }
  const readNode = ownLineageNodeReader(threads) ?? threads.getThreadShell;
  const caller = yield* readNode(threadId).pipe(Effect.mapError(unavailable));
  if (caller === null || caller.deletedAt != null) {
    return yield* new OrchestratorMcpFailure({
      code: "thread_not_found",
      message: "The calling thread was not found.",
    });
  }
  return yield* callerThreadAccess(threads, caller);
});

/**
 * Whether `targetId` is reachable by a caller under `access`: its own tree (itself, its own
 * subagents and theirs, and its lead chain up to the linked root), plus a directly linked
 * chat's own local link peers and their subagent trees. Bot chats are never reachable from a
 * linked chat.
 */
export const isTargetAllowedForCaller = Effect.fn("mcp.isTargetAllowedForCaller")(function* (
  threads: Pick<
    ThreadManagement.ThreadManagementService["Service"],
    "getThreadShell" | "mayHaveThreadLink"
  >,
  access: CallerThreadAccess,
  caller: LinkNode | undefined,
  targetId: ThreadId,
  targetShell?: LinkNode | null,
  listed?: ReadonlyMap<ThreadId, LinkNode>,
): Effect.fn.Return<boolean> {
  if (!access.restricted || caller === undefined) return true;
  if (targetId === caller.id) return true;
  if (isKnownBotThread(targetId)) return false;
  if (access.allowedAncestors.has(targetId)) return true;
  if (access.localLinkPeerIds.has(targetId)) return true;
  const initial =
    targetShell !== undefined
      ? targetShell
      : (listed?.get(targetId) ??
        (yield* threads.getThreadShell(targetId).pipe(Effect.orElseSucceed(() => null))));
  const now = yield* Clock.currentTimeMillis;
  let current: LinkNode | null = initial;
  let peerReachable = access.localLinkPeerIds.size > 0;
  for (let depth = 0; current !== null && depth < 64; depth++) {
    if (peerReachable && bindingLinksOf(current, now).length > 0) peerReachable = false;
    const { parentThreadId, parentEnvironmentId, relationshipToParent } = current.lineage;
    if (
      relationshipToParent !== "subagent" ||
      parentThreadId === null ||
      parentEnvironmentId !== undefined
    ) {
      return false;
    }
    if (parentThreadId === caller.id) return true;
    if (peerReachable && access.localLinkPeerIds.has(parentThreadId)) return true;
    const next = listed?.get(parentThreadId);
    if (next !== undefined) {
      current = next;
    } else {
      current = yield* threads
        .getThreadShell(parentThreadId)
        .pipe(Effect.orElseSucceed(() => null));
    }
  }
  return false;
});

/**
 * Precomputes the exact set of thread ids reachable by a restricted caller using one
 * `subagentFamilyOf` shell snapshot per tree root (zero per-row `getThreadShell` lookups).
 * Pass `includeLocalLinkPeers: false` for own-tree-only lists such as `list_scheduled_tasks`,
 * and `true` (default) for `t3_thread_search`. Returns `null` when the caller is unrestricted.
 */
export const allowedThreadIdsForCaller = Effect.fn("mcp.allowedThreadIdsForCaller")(function* (
  threads: Pick<ThreadManagement.ThreadManagementService["Service"], "getShellSnapshot">,
  access: CallerThreadAccess,
  caller: LinkNode | undefined,
  options?: { readonly includeLocalLinkPeers?: boolean },
): Effect.fn.Return<ReadonlySet<ThreadId> | null> {
  if (!access.restricted || caller === undefined) return null;
  const includePeers = options?.includeLocalLinkPeers !== false;
  const allowed = new Set<ThreadId>([caller.id]);
  for (const ancestorId of access.allowedAncestors) {
    if (!isKnownBotThread(ancestorId)) allowed.add(ancestorId);
  }
  const peerIds = includePeers ? access.localLinkPeerIds : new Set<ThreadId>();
  for (const peerId of peerIds) {
    if (!isKnownBotThread(peerId)) allowed.add(peerId);
  }

  const subagentFamilies = yield* Effect.forEach([caller.id, ...peerIds], (rootId) =>
    threads.getShellSnapshot({ subagentFamilyOf: rootId }).pipe(
      Effect.map((snapshot) => snapshot.threads),
      Effect.orElseSucceed(() => [] as ReadonlyArray<LinkNode>),
    ),
  );

  const childrenByParent = new Map<ThreadId, Array<LinkNode>>();
  const seenNodes = new Set<ThreadId>();
  for (const family of subagentFamilies) {
    for (const node of family) {
      if (seenNodes.has(node.id)) continue;
      seenNodes.add(node.id);
      const { parentThreadId, parentEnvironmentId, relationshipToParent } = node.lineage;
      if (
        relationshipToParent !== "subagent" ||
        parentThreadId === null ||
        parentEnvironmentId !== undefined ||
        isKnownBotThread(node.id)
      ) {
        continue;
      }
      const bucket = childrenByParent.get(parentThreadId);
      if (bucket === undefined) {
        childrenByParent.set(parentThreadId, [node]);
      } else {
        bucket.push(node);
      }
    }
  }

  const now = yield* Clock.currentTimeMillis;
  const walkSubtree = (rootId: ThreadId, stopAtLinkedChild: boolean) => {
    const queue: Array<{ readonly id: ThreadId; readonly depth: number }> = [
      { id: rootId, depth: 0 },
    ];
    const visited = new Set<ThreadId>([rootId]);
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (current.depth >= 64) continue;
      const children = childrenByParent.get(current.id);
      if (children === undefined) continue;
      for (const child of children) {
        if (visited.has(child.id)) continue;
        if (stopAtLinkedChild && bindingLinksOf(child, now).length > 0) continue;
        visited.add(child.id);
        allowed.add(child.id);
        queue.push({ id: child.id, depth: current.depth + 1 });
      }
    }
  };

  walkSubtree(caller.id, false);
  for (const peerId of peerIds) {
    walkSubtree(peerId, true);
  }
  return allowed;
});

/**
 * Whether a scheduled task bound to `taskThreadId` (or unbound when `null`) belongs to `caller`'s
 * own tree under `access`. Unbound tasks and linked peers' tasks are outside a restricted caller's
 * own tree; unshared callers see and manage every task.
 */
export const isScheduledTaskAllowedForCaller = Effect.fn("mcp.isScheduledTaskAllowedForCaller")(
  function* (
    threads: Pick<
      ThreadManagement.ThreadManagementService["Service"],
      "getThreadShell" | "mayHaveThreadLink"
    >,
    access: CallerThreadAccess,
    caller: LinkNode | undefined,
    taskThreadId: ThreadId | null,
  ): Effect.fn.Return<boolean> {
    if (!access.restricted || caller === undefined) return true;
    if (taskThreadId === null) return false;
    return yield* isTargetAllowedForCaller(
      threads,
      { ...access, localLinkPeerIds: new Set<ThreadId>() },
      caller,
      taskThreadId,
    );
  },
);

type AccessThreads = Pick<
  ThreadManagement.ThreadManagementService["Service"],
  "getThreadShell" | "mayHaveThreadLink"
> &
  Partial<Pick<ThreadManagement.ThreadManagementService["Service"], "getThreadLineageNode">>;

/**
 * Refuses any linked chat (and its bound descendants) from inspecting or changing a
 * scheduled task that is unbound or bound outside its own tree.
 */
export const refuseScheduledTaskOutsideTree = Effect.fn("mcp.refuseScheduledTaskOutsideTree")(
  function* (threads: AccessThreads, caller: LinkNode | undefined, taskThreadId: ThreadId | null) {
    const access = yield* callerThreadAccess(threads, caller);
    if (!access.restricted) return;
    if (yield* isScheduledTaskAllowedForCaller(threads, access, caller, taskThreadId)) return;
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: LINKED_SCHEDULED_TASK_DENIED,
    });
  },
);

/** Restricts a linked caller and its subagent descendants. */
export const refuseRestrictedCaller = Effect.fn("mcp.refuseRestrictedCaller")(function* (
  threads: AccessThreads,
  caller: LinkNode | undefined,
  message = LINKED_THREAD_DENIED,
) {
  const access = yield* callerThreadAccess(threads, caller);
  if (!access.restricted) return;
  return yield* new OrchestratorMcpFailure({
    code: "capability_denied",
    message,
  });
});

/**
 * Whether `reader` may read `targetId` now under the ordinary rule: for an answer it asked for
 * earlier, since it can have been linked in between.
 */
export const mayStillRead = Effect.fn("mcp.mayStillRead")(function* (
  threads: AccessThreads,
  reader: LinkNode,
  targetId: ThreadId,
) {
  const access = yield* callerThreadAccess(threads, reader);
  return yield* isTargetAllowedForCaller(threads, access, reader, targetId);
});

/** The other person's agent may be steering the turn by now, so the attachment no longer counts. */
export const PEER_WROTE_SINCE_ATTACHED =
  "The other computer wrote in this turn since; the user has to attach the chat again.";

/** Each owner message that attaches a chat grants at most one send to that chat. */
export const ATTACHED_SEND_ALREADY_USED =
  "This chat already sent a message to that attached chat for this request; the user has to attach it again to send another.";

/** A chat the owner attached, on the computer the attachment names. */
export interface AttachedChat {
  readonly threadId: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly runId: RunId;
  /** Owner messages in `runId` that currently grant one send to this chat. */
  readonly grantMessageIds: ReadonlyArray<MessageId>;
}

type OwnerAttachedThreads = AccessThreads &
  Pick<ThreadManagement.ThreadManagementService["Service"], "getThreadRecords">;

const ownerAttachedChat = Effect.fn("mcp.ownerAttachedChat")(function* (
  threads: OwnerAttachedThreads,
  scope: McpInvocationContext.McpInvocationScope,
  target: { readonly threadId: ThreadId; readonly environmentId?: EnvironmentId | undefined },
  checked: DispatchModes | undefined,
) {
  if (scope.thread === undefined) return "refused";
  const caller = yield* threads.getThreadShell(scope.thread.threadId);
  const now = yield* Clock.currentTimeMillis;
  if (
    caller === null ||
    caller.deletedAt !== null ||
    caller.archivedAt !== null ||
    caller.movedTo !== undefined ||
    caller.moveImport !== undefined ||
    caller.lineage.relationshipToParent === "subagent" ||
    bindingLinksOf(caller, now).length === 0 ||
    (checked !== undefined && exceededDispatchModeLimit(caller, checked) !== undefined)
  )
    return "refused";
  if (!(yield* hasLocalThreadAncestry(threads, caller))) return "refused";
  const { runs } = yield* threads.getThreadRecords(caller.id, ["runs"], { activeRunsOnly: true });
  const run = ThreadManagement.latestActiveRun({ runs });
  if (
    run === undefined ||
    run.id !== caller.activeRunId ||
    run.providerInstanceId !== scope.thread.providerInstanceId
  )
    return "refused";
  const { messages } = yield* threads.getThreadRecords(caller.id, ["messages"], {
    messageRoles: ["user"],
    messageRunIds: [run.id],
  });
  const attached = attachedLinkTargets(messages, run.id).filter(
    (chat) =>
      chat.threadId === target.threadId &&
      (target.environmentId === undefined || chat.environmentId === target.environmentId),
  );
  if (attached.length === 0) return "not-attached";
  const usable = attached.filter((chat) => !chat.peerWroteSince);
  if (usable.length === 0) return "peer-wrote-since";
  const first = usable[0]!;
  return {
    environmentId: first.environmentId,
    threadId: first.threadId,
    runId: run.id,
    grantMessageIds: usable.map((chat) => chat.messageId),
  } satisfies AttachedChat;
});

/**
 * The chat `target` names, which a linked chat may send to because its owner attached it to a
 * message they wrote in the live run. This covers sending text and nothing else on that chat. Only
 * the linked chat itself qualifies, never a subagent of it. Anything that cannot be read refuses.
 *
 * It asks about the caller alone, so a refusal here says nothing about the attached chat. Every
 * answer comes from a fresh read; a dispatch asks again with `checked`, the modes the send was
 * checked with, since a chat lowered since then no longer covers it.
 */
export const requireOwnerAttachedChat = Effect.fn("mcp.requireOwnerAttachedChat")(function* (
  threads: OwnerAttachedThreads,
  scope: McpInvocationContext.McpInvocationScope,
  target: { readonly threadId: ThreadId; readonly environmentId?: EnvironmentId | undefined },
  checked?: DispatchModes,
) {
  const found = yield* ownerAttachedChat(threads, scope, target, checked).pipe(
    Effect.orElseSucceed(() => "refused" as const),
  );
  if (typeof found !== "string") return found satisfies AttachedChat;
  return yield* new OrchestratorMcpFailure({
    code: "capability_denied",
    message: {
      refused: LINKED_THREAD_DENIED,
      "not-attached": LINKED_SEND_DENIED,
      "peer-wrote-since": PEER_WROTE_SINCE_ATTACHED,
    }[found],
  });
});

/** Fails unless an attached chat on this computer takes a message from a sender with `modes`. */
export const requireAttachedChatOpen = Effect.fn("mcp.requireAttachedChatOpen")(function* (
  threads: AccessThreads,
  threadId: ThreadId,
  modes: DispatchModes,
) {
  const open = yield* Effect.gen(function* () {
    if (isKnownBotThread(threadId) || threadId.startsWith(BOT_THREAD_ID_PREFIX)) return false;
    const chat = yield* threads.getThreadShell(threadId);
    return (
      chat !== null &&
      chat.deletedAt === null &&
      chat.archivedAt === null &&
      chat.movedTo === undefined &&
      chat.moveImport === undefined &&
      exceededDispatchModeLimit(modes, chat) === undefined &&
      !(yield* callerThreadAccess(threads, chat)).restricted
    );
  }).pipe(Effect.orElseSucceed(() => false));
  if (!open) return yield* attachedChatClosed();
});

export const attachedChatClosed = () =>
  new OrchestratorMcpFailure({ code: "capability_denied", message: ATTACHED_CHAT_CLOSED });

type TargetLinkNode = LinkNode &
  Partial<Pick<OrchestrationV2ThreadShell, "deletedAt" | "movedTo" | "moveImport">>;

/**
 * Refuses any linked chat (and its bound descendants) from reaching a chat outside its
 * own tree. Unshared chats pass without restriction. `send` is for `t3_thread_send` alone: a
 * linked chat may then also reach a chat its owner attached, and the answer is that chat when only
 * the attachment let it through. Nothing has been asked of the attached chat then.
 */
export const refuseOutsideLinkedTree = Effect.fn("mcp.refuseOutsideLinkedTree")(function* (
  threads: AccessThreads,
  caller: LinkNode | undefined,
  targetId: ThreadId,
  targetShell?: TargetLinkNode | null,
  send?: {
    readonly threads: OwnerAttachedThreads;
    readonly scope: McpInvocationContext.McpInvocationScope;
  },
) {
  const access = yield* callerThreadAccess(threads, caller);
  if (!access.restricted) return undefined;
  if (yield* isTargetAllowedForCaller(threads, access, caller, targetId, targetShell))
    return undefined;
  if (send !== undefined) {
    const here =
      targetShell !== undefined
        ? targetShell
        : yield* threads.getThreadShell(targetId).pipe(Effect.mapError(unavailable));
    const named = parseThreadReference(targetId);
    const liveHere =
      here !== null &&
      here.deletedAt == null &&
      here.movedTo === undefined &&
      here.moveImport === undefined;
    return yield* requireOwnerAttachedChat(
      send.threads,
      send.scope,
      liveHere
        ? { threadId: targetId, environmentId: send.scope.environmentId }
        : {
            threadId: ThreadId.make(named.threadId),
            ...(named.environmentId === undefined
              ? {}
              : { environmentId: EnvironmentId.make(named.environmentId) }),
          },
    );
  }
  return yield* new OrchestratorMcpFailure({
    code: "capability_denied",
    message: LINKED_THREAD_DENIED,
  });
});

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
    (caller.activeRunProviderInstanceId ?? caller.providerInstanceId) !==
      scope.thread?.providerInstanceId
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "parent_not_active",
          message: TURN_ENDED,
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
    context.scope.environmentId,
  );
  yield* refuseLinkedSubagentPeer(context.threads, context.caller, targetId);
  const shell = yield* context.threads.getThreadShell(targetId).pipe(Effect.mapError(unavailable));
  yield* refuseOutsideLinkedTree(context.threads, context.caller, targetId, shell);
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

/**
 * Whether `caller` is bound by a link and which threads' finalized files in `attachmentsDir`
 * `caller` may read for `copyToThread` or `show_card`: its own tree (itself, subagents, workflow
 * siblings, and forks) when unrestricted, narrowed to its linked subagent tree (excluding link
 * peers, bots, and unowned store files) when restricted.
 */
export const callerAttachmentAccess = Effect.fn("mcp.callerAttachmentAccess")(function* (
  threads: Pick<
    ThreadManagement.ThreadManagementService["Service"],
    "getThreadShell" | "getThreadLineageNode" | "getShellSnapshot" | "mayHaveThreadLink"
  >,
  caller: LinkNode | undefined,
  extraThreadIds: Iterable<ThreadId> = [],
): Effect.fn.Return<
  {
    readonly shared: boolean;
    readonly allowedThreadIds: ReadonlySet<ThreadId>;
  } & CallerAttachmentAccess
> {
  const allowed = new Set<ThreadId>(extraThreadIds);
  if (caller === undefined) {
    return { shared: false, allowedThreadIds: allowed };
  }
  allowed.add(caller.id);

  const callerLineage: LinkNode["lineage"] | undefined = caller.lineage;
  if (callerLineage === undefined) {
    return { shared: false, allowedThreadIds: allowed };
  }

  const threadsWithLink = {
    ...threads,
    mayHaveThreadLink:
      Object.hasOwn(threads, "mayHaveThreadLink") && typeof threads.mayHaveThreadLink === "function"
        ? threads.mayHaveThreadLink
        : () => Effect.succeed(false),
  };

  const access = yield* callerThreadAccess(threadsWithLink, caller);
  if (access.restricted) {
    if (
      !Object.hasOwn(threads, "getShellSnapshot") ||
      typeof threads.getShellSnapshot !== "function"
    ) {
      for (const ancestorId of access.allowedAncestors) {
        if (!isKnownBotThread(ancestorId)) allowed.add(ancestorId);
      }
      return { shared: true, allowedThreadIds: allowed };
    }
    const scoped = yield* allowedThreadIdsForCaller(
      { getShellSnapshot: threads.getShellSnapshot },
      access,
      caller,
      { includeLocalLinkPeers: false },
    );
    if (scoped !== null) {
      for (const id of scoped) allowed.add(id);
    }
    return { shared: true, allowedThreadIds: allowed };
  }

  return {
    shared: false,
    allowedThreadIds: yield* treeAttachmentThreadIds(threads, caller, allowed),
  };
});

/**
 * Threads whose stored files in `attachmentsDir` `caller` may read for `copyToThread` or
 * `show_card`: its own tree (itself, subagents, workflow siblings, and forks), narrowed to its
 * linked subagent tree (excluding link peers and bots) when `caller` is restricted.
 */
export const allowedAttachmentThreadIdsForCaller = Effect.fn(
  "mcp.allowedAttachmentThreadIdsForCaller",
)(function* (
  threads: Pick<
    ThreadManagement.ThreadManagementService["Service"],
    "getThreadShell" | "getThreadLineageNode" | "getShellSnapshot" | "mayHaveThreadLink"
  >,
  caller: LinkNode | undefined,
  extraThreadIds: Iterable<ThreadId> = [],
): Effect.fn.Return<ReadonlySet<ThreadId>> {
  const result = yield* callerAttachmentAccess(threads, caller, extraThreadIds);
  return result.allowedThreadIds;
});
