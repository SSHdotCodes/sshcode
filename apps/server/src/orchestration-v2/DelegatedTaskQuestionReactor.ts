import {
  CommandId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type RunId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { isStorageUnavailable } from "../persistence/retrySqliteFull.ts";
import { forkParked } from "../serverActivation.ts";
import {
  delegatedTaskQuestionIds,
  delegatedTaskQuestionNotice,
} from "./delegatedTaskQuestionNotice.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

/** Questions read per startup recovery page. */
const PENDING_QUESTION_RECOVERY_LIMIT = 100;

/**
 * Wakes the parent of an app-owned delegated task when the task asks a question. The question
 * blocks the task until someone answers it, and the user rarely watches child threads, so the
 * parent agent is told to answer it or to ask the user. Only questions are routed: approvals
 * cannot be answered through the pending request tools.
 */
export class DelegatedTaskQuestionReactor extends Context.Service<
  DelegatedTaskQuestionReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/DelegatedTaskQuestionReactor") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;

  // During the backoff someone can answer the question, stop the task or take it over.
  // Recheck both ends before each attempt, keeping the same command id.
  const wakeParent = Effect.fnUntraced(
    function* (
      {
        threadId: parentThreadId,
        childThreadId,
        id: taskId,
      }: Pick<OrchestrationV2Subagent, "threadId" | "childThreadId" | "id">,
      requestId: OrchestrationV2RuntimeRequest["id"],
    ) {
      if (childThreadId === null) return;
      const parent = yield* projections.getThreadRecords(parentThreadId, ["subagents", "runs"], {
        subagentIds: [taskId],
        activeRunsOnly: true,
      });
      const task = parent.subagents.find(
        (candidate) =>
          candidate.origin === "app_owned" &&
          candidate.remote === undefined &&
          candidate.id === taskId &&
          candidate.childThreadId === childThreadId &&
          candidate.completionDelivery?.state !== "disposed",
      );
      if (
        task === undefined ||
        parent.thread.archivedAt !== null ||
        parent.thread.deletedAt !== null
      ) {
        return;
      }
      const { request, item } = yield* projections.getRuntimeResponseContext(
        childThreadId,
        requestId,
      );
      if (request?.status !== "pending" || request.kind !== "user_input") return;
      // A blocking delegate_task wait delivers the question itself.
      if (
        task.completionWake === "settled_only" &&
        request.responseCapability.type === "live" &&
        parent.runs.some(
          (run) =>
            run.id === task.runId &&
            (run.status === "preparing" || run.status === "starting" || run.status === "running"),
        )
      ) {
        return;
      }
      yield* engine.dispatch({
        type: "message.dispatch",
        threadId: task.threadId,
        ...delegatedTaskQuestionNotice(
          task,
          childThreadId,
          request.id,
          request.responseCapability.type,
          item?.type === "user_input_request" ? item.questions : [],
        ),
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
    },
    Effect.retry({
      // An open question can outlast a storage outage. Retry the whole check
      // so a reply or a Stop during the outage still wins.
      schedule: Schedule.min([
        Schedule.exponential("500 millis"),
        Schedule.spaced("5 seconds"),
      ]).pipe(Schedule.while(({ attempt, input }) => attempt <= 3 || isStorageUnavailable(input))),
      while: (error) => error._tag !== "OrchestratorCommandPreviouslyRejectedError",
    }),
  );

  const relayQuestion = Effect.fnUntraced(function* (
    child: OrchestrationV2AppThread,
    request: OrchestrationV2RuntimeRequest,
    runId: RunId | undefined,
  ) {
    const parentThreadId = child.lineage.parentThreadId;
    if (parentThreadId === null || child.lineage.parentEnvironmentId !== undefined) return;
    const { runs } = yield* projections.getThreadRecords(child.id, ["runs"]);
    const run =
      runs.find((run) => run.id === runId) ?? runs.toSorted((a, b) => b.ordinal - a.ordinal)[0];
    const taskId =
      run?.delegatedTaskId ??
      (child.forkedFrom?.type === "node" ? child.forkedFrom.nodeId : undefined);
    if (taskId === undefined) return;
    yield* wakeParent(
      { threadId: parentThreadId, childThreadId: child.id, id: taskId },
      request.id,
    );
  });

  const handle: DelegatedTaskQuestionReactor["Service"]["handle"] = (event) =>
    Effect.gen(function* () {
      if (event.type === "run.updated") {
        // Not interrupted, cancelled or rolled back: those are the user's Stop or
        // rollback, and a question wake would queue a new lead turn right after it.
        // The question still reaches the lead when its next turn ends.
        if (!["completed", "failed", "waiting"].includes(event.payload.status)) return;
        const parent = yield* projections.getThreadRecords(event.threadId, ["subagents"], {
          unfinishedTaskRunId: event.payload.id,
        });
        if (parent.thread.archivedAt !== null || parent.thread.deletedAt !== null) return;
        // A cancelled wait can switch to "always" after a live question
        // was suppressed. Recheck the pending request, not the current policy.
        // Its stable command ID also covers an earlier successful notice.
        for (const task of parent.subagents) {
          if (
            task.origin !== "app_owned" ||
            task.remote !== undefined ||
            task.completionDelivery?.state === "disposed" ||
            task.childThreadId === null
          ) {
            continue;
          }
          const child = yield* projections.getThreadRecords(
            task.childThreadId,
            ["runtimeRequests"],
            {
              pendingRuntimeRequestsOnly: true,
            },
          );
          for (const request of child.runtimeRequests) {
            if (
              request.kind !== "user_input" ||
              request.status !== "pending" ||
              request.responseCapability.type !== "live"
            ) {
              continue;
            }
            yield* wakeParent(task, request.id).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("catching up a delegated task question failed", {
                  taskId: task.id,
                  requestId: request.id,
                  cause,
                }),
              ),
            );
          }
        }
        return;
      }
      if (event.type !== "runtime-request.updated" || event.payload.kind !== "user_input") {
        return;
      }
      const child = yield* projections.getThread(event.threadId);
      const parentThreadId = child.lineage.parentThreadId;
      if (parentThreadId === null || child.lineage.parentEnvironmentId !== undefined) return;
      const request = yield* projections.getRuntimeRequest(event.threadId, event.payload.id);
      // Keyed by the request, so a request updated while still pending wakes the parent once.
      const key = `${parentThreadId}:${event.payload.id}`;
      const { messageId } = delegatedTaskQuestionIds(parentThreadId, event.payload.id);
      if (event.payload.status !== "pending" || request?.status !== "pending") {
        const parent = yield* projections.getThreadRecords(parentThreadId, ["runs"], {
          activeRunsOnly: true,
        });
        const queued = parent.runs.find(
          (run) => run.status === "queued" && run.userMessageId === messageId,
        );
        if (queued !== undefined) {
          yield* engine.dispatch({
            type: "queued-run.cancel",
            commandId: CommandId.make(`server:delegated-task-question-cancel:${key}`),
            threadId: parentThreadId,
            runId: queued.id,
          });
        }
        return;
      }
      yield* relayQuestion(child, request, event.runId);
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("waking the parent of a delegated task question failed", {
          threadId: event.threadId,
          cause,
        }),
      ),
    );

  // The live tail misses a question committed before a crash, or one whose notice failed. The
  // notice keeps its command id, so one already delivered is not repeated.
  const relayPendingQuestions = Effect.gen(function* () {
    let before: Parameters<typeof projections.getPendingChildQuestions>[1];
    while (true) {
      const questions = yield* projections.getPendingChildQuestions(
        PENDING_QUESTION_RECOVERY_LIMIT,
        before,
      );
      for (const { threadId, runId, request } of questions) {
        yield* projections.getThread(threadId).pipe(
          Effect.flatMap((child) => relayQuestion(child, request, runId ?? undefined)),
          Effect.catchCause((cause) =>
            Effect.logWarning("relaying a pending delegated task question failed", {
              threadId,
              requestId: request.id,
              cause,
            }),
          ),
        );
      }
      if (questions.length < PENDING_QUESTION_RECOVERY_LIMIT) break;
      const last = questions[questions.length - 1]!.request;
      before = { createdAt: last.createdAt, requestId: last.id };
    }
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("reading pending delegated task questions failed", { cause }),
    ),
  );

  const start: DelegatedTaskQuestionReactor["Service"]["start"] = () =>
    forkParked(
      Effect.gen(function* () {
        // Questions up to this cursor are relayed from the projection, later ones from the tail.
        const afterSequence = yield* eventSink.latestSequence();
        yield* relayPendingQuestions;
        // Each stream keeps one type before buffering, so a notice waiting on a busy parent
        // retains no transcript events. The handlers read the projection, so the two types
        // need not interleave in commit order.
        yield* Stream.runForEach(
          Stream.merge(
            eventSink.stream({ afterSequence, eventType: "run.updated" }),
            eventSink.stream({ afterSequence, eventType: "runtime-request.updated" }),
          ),
          (stored) => handle(stored.event),
        );
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("delegated task question event stream failed", { cause }),
        ),
      ),
    );

  return { start, handle } satisfies DelegatedTaskQuestionReactor["Service"];
});

export const layer = Layer.effect(DelegatedTaskQuestionReactor, make);
