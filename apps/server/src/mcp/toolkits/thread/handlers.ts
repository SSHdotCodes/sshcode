import {
  type CommandId,
  type RuntimeRequestId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
  type RunId,
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadReference,
  type OrchestrationV2Command,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { normalizeAnswerKeys, pendingUserQuestion } from "../../pendingQuestions.ts";
import { modelSelectionCommandType } from "@t3tools/shared/model";

import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  allowedThreadIdsForCaller,
  assertTargetWithinLimits,
  callerThreadAccess,
  dispatchFailure,
  linkOwner,
  loadCaller,
  peerSideOf,
  refuseLinkedPeerTask,
  refuseOutsideLinkedTree,
  refuseRestrictedCaller,
  refuseScheduledTaskOutsideTree,
  newCommandId,
  readCaller,
  readThread,
  LINKED_CREATE_THREAD_DENIED,
  unavailable,
} from "../../threadAccess.ts";
import { LINK_PEER_WRITE_DENIED } from "../../../orchestration-v2/ThreadLinks.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as ScheduledTasks from "../../../scheduledTasks/ScheduledTaskService.ts";
import { queuedRunsInDeliveryOrder } from "../../../orchestration-v2/QueuedRunOrder.ts";
import { PendingRequestToolkit, ThreadToolkit } from "./tools.ts";

function queueEntry(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  runId: RunId,
  limit: number,
) {
  const run = projection.runs.find((run) => run.id === runId && run.status === "queued");
  const message = projection.messages.find((message) => message.id === run?.userMessageId);
  if (run === undefined || message === undefined) return undefined;
  const characters = Array.from(message.text);
  return {
    queuedRunId: run.id,
    text: characters.slice(0, limit).join(""),
    truncated: characters.length > limit,
  };
}
const dispatch = Effect.fn("mcp.dispatchThreadCommand")(function* (
  threadId: OrchestratorMcpThreadReference | undefined,
  command: (common: { commandId: CommandId; threadId: ThreadId }) => OrchestrationV2Command,
) {
  const { threads, projection } = yield* readThread(threadId);
  const result = yield* threads
    .dispatch(command({ commandId: yield* newCommandId(), threadId: projection.thread.id }))
    .pipe(Effect.mapError(dispatchFailure));
  return { sequence: result.sequence };
});

const MAX_OWNED_SUBAGENT_QUESTION_CHECKS = 20;
const AMBIGUOUS_PENDING_REQUEST_MESSAGE =
  "More than one subagent has that pending request id. Pass `threadId` to pick one.";
/**
 * Best-effort prioritization hint for legacy `runtime-request:ask-user:<threadId>:<key>` ids
 * when a lead has more than `MAX_OWNED_SUBAGENT_QUESTION_CHECKS` children. Current `q<hex>`
 * ask-user ids embed no thread id and are found via the waiting/running/recent scan.
 */
function extractLegacyAskUserThreadId(requestId: RuntimeRequestId): ThreadId | undefined {
  const prefix = "runtime-request:ask-user:";
  if (!requestId.startsWith(prefix)) return undefined;
  const rest = requestId.slice(prefix.length);
  const sep = rest.indexOf(":");
  if (sep <= 0) return undefined;
  try {
    const decoded = decodeURIComponent(rest.slice(0, sep));
    return decoded.length > 0 ? ThreadId.make(decoded) : undefined;
  } catch {
    return undefined;
  }
}

const readQuestion = Effect.fn("mcp.readQuestion")(function* (input: {
  threadId?: OrchestratorMcpThreadReference | undefined;
  requestId: RuntimeRequestId;
}) {
  const context = yield* readThread(input.threadId, ["runtimeRequests", "turnItems"], {
    pendingRuntimeRequestControls: true,
    turnItemTypes: ["user_input_request"],
  });
  const own = yield* Effect.result(pendingUserQuestion(context.projection, input.requestId));
  if (Result.isSuccess(own)) {
    return { ...context, item: own.success, resolvedFromOwnedSubagent: false as const };
  }
  if (
    input.threadId !== undefined ||
    own.failure.code !== "invalid_request" ||
    context.caller === undefined
  ) {
    return yield* own.failure;
  }
  const parentSubagents = yield* context.threads
    .getThreadRecords(context.caller.id, ["subagents"])
    .pipe(
      Effect.map((records) => records.subagents),
      Effect.orElseSucceed(() => []),
    );
  const ownedLocal = parentSubagents.filter(
    (candidate) =>
      candidate.origin === "app_owned" &&
      candidate.remote === undefined &&
      candidate.childThreadId !== null &&
      candidate.childThreadId !== context.caller?.id,
  );
  const hintedThreadId = extractLegacyAskUserThreadId(input.requestId);
  const prioritized: ThreadId[] = [];
  const seen = new Set<ThreadId>();
  const pushCandidate = (id: ThreadId | null | undefined) => {
    if (id == null || seen.has(id) || prioritized.length >= MAX_OWNED_SUBAGENT_QUESTION_CHECKS)
      return;
    seen.add(id);
    prioritized.push(id);
  };
  if (hintedThreadId !== undefined) {
    for (const candidate of ownedLocal) {
      if (candidate.childThreadId === hintedThreadId) pushCandidate(candidate.childThreadId);
    }
  }
  for (let i = ownedLocal.length - 1; i >= 0; i -= 1) {
    const candidate = ownedLocal[i]!;
    if (
      candidate.status === "waiting" ||
      candidate.status === "running" ||
      candidate.status === "pending"
    ) {
      pushCandidate(candidate.childThreadId);
    }
  }
  for (let i = ownedLocal.length - 1; i >= 0; i -= 1) {
    pushCandidate(ownedLocal[i]!.childThreadId);
  }
  const candidates = yield* Effect.forEach(prioritized, (childThreadId) =>
    Effect.gen(function* () {
      const child = yield* Effect.result(
        readThread(childThreadId, ["runtimeRequests", "turnItems"], {
          pendingRuntimeRequestControls: true,
          turnItemTypes: ["user_input_request"],
        }),
      );
      if (Result.isFailure(child)) return undefined;
      const item = yield* Effect.result(
        pendingUserQuestion(child.success.projection, input.requestId),
      );
      if (Result.isFailure(item)) return undefined;
      return { ...child.success, item: item.success, resolvedFromOwnedSubagent: true as const };
    }),
  );
  const matches = candidates.filter((entry) => entry !== undefined);
  if (matches.length > 1) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: AMBIGUOUS_PENDING_REQUEST_MESSAGE,
    });
  }
  if (matches.length === 1) {
    return matches[0]!;
  }
  return yield* own.failure;
});

const assertWritableResolvedTarget = Effect.fn("mcp.assertWritableResolvedTarget")(function* (
  targetThreadId: ThreadId,
) {
  const caller = yield* loadCaller();
  if (targetThreadId === caller.scope.thread?.threadId) return;
  const owner = yield* linkOwner(caller.threads, caller.caller);
  const side = yield* peerSideOf(caller.threads, owner, targetThreadId);
  if (side !== undefined)
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: LINK_PEER_WRITE_DENIED,
    });
  const target = yield* caller.threads
    .getThreadShell(targetThreadId)
    .pipe(Effect.mapError(unavailable));
  yield* refuseOutsideLinkedTree(caller.threads, caller.caller, targetThreadId, target);
  if (target !== null && target.deletedAt === null) {
    yield* assertTargetWithinLimits(caller.limits, target);
  }
});
/** A field the chosen action needs. `null` counts as given, as in `beforeRunId: null`. */
const required = <A>(value: A | undefined, name: string) =>
  value === undefined
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `This action needs \`${name}\`.`,
        }),
      )
    : Effect.succeed(value);
/** A tool that changes `threadId`, or the caller's own thread when it is omitted. */
const writesThread = <
  P extends { readonly threadId?: OrchestratorMcpThreadReference | undefined },
  A,
  E,
  R,
>(
  handle: (params: P) => Effect.Effect<A, E, R>,
) => McpToolAccess.writesThreads((params: P) => [params.threadId], handle);

const pendingRequestHandlers: McpToolAccess.Handlers<(typeof PendingRequestToolkit)["tools"]> = {
  t3_pending_request_list: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const { projection } = yield* readThread(input.threadId, ["runtimeRequests"], {
        pendingRuntimeRequestsOnly: true,
      });
      return {
        requestIds: projection.runtimeRequests
          .filter((request) => request.kind === "user_input" && request.status === "pending")
          .map((request) => request.id),
      };
    }),
  ),
  t3_pending_request_read: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const { item } = yield* readQuestion(input);
      return { questions: item.questions };
    }),
  ),
  t3_pending_request_respond: writesThread((input) =>
    Effect.gen(function* () {
      const { threads, projection, caller, item, resolvedFromOwnedSubagent } =
        yield* readQuestion(input);
      if (resolvedFromOwnedSubagent) {
        yield* assertWritableResolvedTarget(projection.thread.id);
      }
      // A linked chat's subagent answers as that chat for the link's limits.
      const actor = (yield* linkOwner(threads, caller)) ?? caller;
      const result = yield* threads
        .dispatch({
          type: "runtime-request.respond",
          threadId: projection.thread.id,
          commandId: yield* newCommandId(),
          requestId: input.requestId,
          ...(actor === undefined ? {} : { mcpCallerThreadId: actor.id }),
          answers: normalizeAnswerKeys(
            input.answers,
            new Set(item.questions.map((question) => question.id)),
          ),
        })
        .pipe(Effect.mapError(dispatchFailure));
      return { sequence: result.sequence };
    }),
  ),
};

/** Only the question tools, for the agent surface that omits the rest of this toolkit. */
export const layerPendingRequests = McpToolAccess.toLayer(
  PendingRequestToolkit,
  pendingRequestHandlers,
);

export const layer = McpToolAccess.toLayer(ThreadToolkit, {
  ...pendingRequestHandlers,
  run_scheduled_task_now: McpToolAccess.writesEnvironment((input, check) =>
    Effect.gen(function* () {
      const scheduler = yield* ScheduledTasks.ScheduledTaskService;
      const { tasks } = yield* scheduler.list().pipe(Effect.mapError(unavailable));
      const existing = tasks.find((task) => task.id === input.taskId);
      const { caller, threads } = yield* check;
      if (existing !== undefined) {
        yield* refuseLinkedPeerTask(threads, caller, existing.threadId);
      }
      yield* refuseScheduledTaskOutsideTree(threads, caller, existing?.threadId ?? null);
      if (existing === undefined)
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "The scheduled task was not found.",
        });
      const { task } = yield* scheduler
        .runNow({ id: input.taskId })
        .pipe(Effect.mapError(unavailable));
      return {
        taskId: task.id,
        threadId: task.threadId,
        lastRunStatus: task.lastRunStatus,
        lastRunError: task.lastRunError,
        runCount: task.runCount,
        nextRunAt: task.nextRunAt,
      };
    }),
  ),
  t3_thread_search: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const { caller, threads } = yield* readCaller();
      const { projectId: requested, ...query } = input;
      // Like the other project tools, an omitted project means the caller's own; a client
      // outside a thread searches every project.
      const projectId = requested ?? caller?.projectId;
      const threadSearch = yield* ThreadSearch.ThreadSearch;
      const { nextCursor: _nextCursor, ...result } = yield* threadSearch
        .search({ ...query, mode: query.mode ?? "hybrid" })
        .pipe(Effect.mapError(unavailable));
      const inProject =
        projectId === undefined
          ? result.matches
          : result.matches.filter((match) => match.projectId === projectId);
      // A linked chat (and its bound descendants) only sees matches in its own tree
      // (plus a directly linked chat's own local link peers); unshared chats see all matches.
      const access = yield* callerThreadAccess(threads, caller);
      if (!access.restricted || inProject.length === 0) return { ...result, matches: inProject };
      const allowedIds = yield* allowedThreadIdsForCaller(threads, access, caller, {
        includeLocalLinkPeers: true,
      });
      return {
        ...result,
        matches:
          allowedIds === null
            ? inProject
            : inProject.filter((match) => allowedIds.has(match.threadId)),
      };
    }),
  ),
  t3_thread_transfer: McpToolAccess.either(
    (input) => input.action === "status",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { projection } = yield* readThread(input.threadId, ["contextTransfers"]);
        return {
          transfers: projection.contextTransfers.map(
            ({ id, sourceThreadId, targetThreadId, status }) => ({
              id,
              sourceThreadId,
              targetThreadId,
              status,
            }),
          ),
        };
      }),
    ),
    McpToolAccess.writesThreads(
      (input) => [input.threadId, input.targetThreadId],
      (input) =>
        Effect.gen(function* () {
          const sourcePoint = input.sourcePoint ?? { type: "latest_stable" as const };
          const { threads, projection, caller } = yield* readThread(input.threadId);
          const commandId = yield* newCommandId();
          if (input.action === "merge_back") {
            const targetReference = yield* required(input.targetThreadId, "targetThreadId");
            const { projection: targetProjection } = yield* readThread(targetReference);
            const targetThreadId = targetProjection.thread.id;
            const result = yield* threads
              .dispatch({
                type: "thread.merge_back",
                commandId,
                sourceThreadId: projection.thread.id,
                targetThreadId,
                sourcePoint,
                createdBy: "agent",
                creationSource: "mcp",
              })
              .pipe(Effect.mapError(dispatchFailure));
            return { sequence: result.sequence, targetThreadId };
          }
          yield* refuseRestrictedCaller(threads, caller, LINKED_CREATE_THREAD_DENIED);
          const targetThreadId = ThreadId.make(`${commandId}:fork`);
          const result = yield* threads
            .dispatch({
              type: "thread.fork",
              commandId,
              sourceThreadId: projection.thread.id,
              targetThreadId,
              sourcePoint,
              ...(input.title === undefined ? {} : { title: input.title }),
              createdBy: "agent",
              creationSource: "mcp",
            })
            .pipe(Effect.mapError(dispatchFailure));
          return { sequence: result.sequence, targetThreadId };
        }),
    ),
  ),
  t3_thread_configure: McpToolAccess.either(
    (input) => input.modelSelection === undefined,
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const {
          projection: { thread },
        } = yield* readThread(input.threadId);
        return {
          threadId: thread.id,
          modelSelection: thread.modelSelection,
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
        };
      }),
    ),
    writesThread((input) =>
      Effect.gen(function* () {
        const modelSelection = yield* required(input.modelSelection, "modelSelection");
        const {
          threads,
          projection: { thread },
        } = yield* readThread(input.threadId);
        const type = modelSelectionCommandType(thread.providerInstanceId, modelSelection);
        const result = yield* threads
          .dispatch({ type, threadId: thread.id, commandId: yield* newCommandId(), modelSelection })
          .pipe(Effect.mapError(dispatchFailure));
        return { sequence: result.sequence };
      }),
    ),
  ),
  t3_queue: McpToolAccess.either(
    (input) => input.action === "list" || input.action === "read",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { projection } = yield* readThread(input.threadId, ["runs", "messages"]);
        if (input.action === "list") {
          const runs = queuedRunsInDeliveryOrder(projection);
          const cursor = input.cursor ?? 0;
          const end = cursor + (input.limit ?? 20);
          return {
            items: runs.slice(cursor, end).flatMap((run) => {
              const entry = queueEntry(projection, run.id, 1000);
              return entry === undefined ? [] : [entry];
            }),
            nextCursor: end < runs.length ? end : null,
          };
        }
        const queuedRunId = yield* required(input.queuedRunId, "queuedRunId");
        return (
          queueEntry(projection, queuedRunId, 16000) ??
          (yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "The queued message was not found.",
          }))
        );
      }),
    ),
    writesThread((input) =>
      Effect.gen(function* () {
        const runId = yield* required(input.queuedRunId, "queuedRunId");
        switch (input.action) {
          case "edit": {
            const text = yield* required(input.text, "text");
            return yield* dispatch(input.threadId, (common) => ({
              ...common,
              type: "queued-run.edit",
              runId,
              text,
            }));
          }
          case "reorder": {
            const beforeRunId = yield* required(input.beforeRunId, "beforeRunId");
            return yield* dispatch(input.threadId, (common) => ({
              ...common,
              type: "queued-run.reorder",
              runId,
              beforeRunId,
            }));
          }
          case "promote_to_steer": {
            const targetRunId = yield* required(input.targetRunId, "targetRunId");
            return yield* dispatch(input.threadId, (common) => ({
              ...common,
              type: "queued-message.promote-to-steer",
              queuedRunId: runId,
              targetRunId,
            }));
          }
          default:
            return yield* dispatch(input.threadId, (common) => ({
              ...common,
              type: "queued-run.cancel",
              runId,
            }));
        }
      }),
    ),
  ),
  t3_thread_organize: writesThread((input) =>
    Effect.gen(function* () {
      const { threads, projection, caller } = yield* readThread(input.threadId);
      const common = { commandId: yield* newCommandId(), threadId: projection.thread.id };
      if (input.action === "settle") {
        return yield* threads
          .settleThread({ ...common, byOwnAgent: caller?.id === projection.thread.id })
          .pipe(Effect.mapError(dispatchFailure));
      }
      let command: OrchestrationV2Command;
      switch (input.action) {
        case "snooze":
          if (input.snoozedUntil === undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "snooze requires snoozedUntil.",
            });
          }
          command = { ...common, type: "thread.snooze", snoozedUntil: input.snoozedUntil };
          break;
        case "unsnooze":
        case "unsettle":
          command = { ...common, type: `thread.${input.action}`, reason: "user" };
          break;
        case "mark_unread":
          command = { ...common, type: "thread.mark-unread" };
          break;
        default:
          command = { ...common, type: `thread.${input.action}` };
      }
      const result = yield* threads.dispatch(command).pipe(Effect.mapError(dispatchFailure));
      return { sequence: result.sequence };
    }),
  ),
});
