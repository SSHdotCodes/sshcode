import {
  CommandId,
  isOverviewThreadId,
  type OrchestrationV2ThreadProjection,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import { isUndeliveredMailboxSteer } from "./NotificationMailbox.ts";
import { taskReference } from "./taskReference.ts";

const CONTINUATION_MESSAGE_TEXT = "Background task completed.";

function delegatedCompletionText(taskIds: ReadonlyArray<string>): string {
  return `Tasks finished. Read task_status: ${taskIds.map(taskReference).join(", ")}.`;
}

function currentDelegatedCompletionDelivery(
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "runs" | "providerTurns">,
  completion: NonNullable<
    ProviderContinuationRequests.ProviderContinuationRequest["delegatedCompletion"]
  >,
) {
  const sourceRun = projection.runs.find((candidate) => candidate.id === completion.parentRunId);
  const delivery = sourceRun?.delegatedCompletion?.delivery;
  const alreadyDispatched = projection.messages.some(
    (message) => message.id === completion.messageId,
  );
  if (
    sourceRun?.delegatedCompletion?.disposition !== "open" ||
    delivery === null ||
    delivery === undefined ||
    delivery.generation !== completion.generation ||
    delivery.messageId !== completion.messageId ||
    (alreadyDispatched && !isUndeliveredMailboxSteer(projection, completion.messageId))
  ) {
    return undefined;
  }
  return delivery;
}

function delegatedCompletionKey(
  request: ProviderContinuationRequests.ProviderContinuationRequest,
  completion: NonNullable<
    ProviderContinuationRequests.ProviderContinuationRequest["delegatedCompletion"]
  >,
): string {
  return `${request.threadId}:${completion.parentRunId}:${completion.generation}:${completion.messageId}`;
}

/**
 * Drains ProviderContinuationRequests and dispatches an internal
 * message.dispatch per request so the wake turn buffered by the adapter is
 * ingested as a normal run. Delegated completions are durable mailbox offers:
 * the orchestrator selects native steering or queued delivery under its thread
 * lock. Adapter-buffered continuations still queue behind active work.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const ids = yield* IdAllocator.IdAllocatorV2;
    const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const threadLocks = yield* KeyedLock.make<ThreadId>();
    const inFlight = new Map<string, { offeredAgain: boolean }>();

    const dispatchContinuation = Effect.fn("ProviderContinuationService.dispatchContinuation")(
      function* (request: ProviderContinuationRequests.ProviderContinuationRequest) {
        if (isOverviewThreadId(request.threadId)) {
          yield* (
            request.clearIfCurrent?.() ?? request.dispatchIfCurrent?.(Effect.void) ?? Effect.void
          );
          return;
        }
        const projection = yield* threads.getThreadRecords(
          request.threadId,
          ["messages", "runs", "providerTurns"],
          {
            messageIds:
              request.delegatedCompletion === undefined
                ? []
                : [request.delegatedCompletion.messageId],
          },
        );
        if (projection.thread.archivedAt !== null || projection.thread.deletedAt !== null) {
          yield* Effect.logInfo("orchestration-v2.provider-continuation.thread-archived", {
            threadId: request.threadId,
            providerThreadId: request.providerThreadId,
          });
          // No continuation turn will start to clear the adapter's sticky offer.
          if (request.clearIfCurrent !== undefined) {
            yield* request.clearIfCurrent();
          } else if (request.dispatchIfCurrent !== undefined) {
            // Backward compatibility for request producers without an explicit
            // drop callback.
            yield* request.dispatchIfCurrent(Effect.void);
          }
          return;
        }
        if (request.delegatedCompletion !== undefined) {
          const delivery = currentDelegatedCompletionDelivery(
            projection,
            request.delegatedCompletion,
          );
          if (delivery === undefined) return;
          const commandId = yield* ids.allocate.command({
            fixtureName: "delegated-completion",
            commandName: "dispatch",
          });
          yield* threads
            .dispatch({
              type: "message.dispatch",
              commandId,
              threadId: request.threadId,
              messageId: delivery.messageId,
              text: delegatedCompletionText(delivery.taskIds),
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
              createdBy: "agent",
              creationSource: "server",
              delegatedCompletion: {
                parentRunId: request.delegatedCompletion.parentRunId,
                generation: delivery.generation,
                taskIds: delivery.taskIds,
              },
            })
            .pipe(
              // The project turned the target instance off between the cohort
              // read above and this dispatch. The finalize that claimed this
              // delivery already wrote the children's results to the parent's
              // history unconditionally, so nothing is lost: dispose each
              // task's delivery to consume it instead of leaving it open to
              // retry. (An acknowledgement no run observed consumes nothing.) The parent's
              // next turn against an enabled instance reads those results from
              // history the same way any turn does; nothing here re-offers
              // this generation.
              Effect.catchTags({
                ThreadManagementProviderInstanceDisabledError: (error) =>
                  Effect.logInfo(
                    "orchestration-v2.provider-continuation.delegated-completion-disabled",
                    {
                      threadId: request.threadId,
                      projectId: error.projectId,
                      instanceId: error.instanceId,
                    },
                  ).pipe(
                    Effect.andThen(
                      Effect.forEach(
                        delivery.taskIds,
                        (taskId) =>
                          ids.allocate
                            .command({
                              fixtureName: "delegated-completion",
                              commandName: "dispose-disabled",
                            })
                            .pipe(
                              Effect.flatMap((disposeCommandId) =>
                                threads.dispatch({
                                  type: "delegated_task.completion-delivery.dispose",
                                  commandId: disposeCommandId,
                                  parentThreadId: request.threadId,
                                  taskId,
                                }),
                              ),
                            ),
                        { discard: true },
                      ),
                    ),
                    Effect.andThen(
                      request.clearIfCurrent !== undefined
                        ? request.clearIfCurrent()
                        : request.dispatchIfCurrent !== undefined
                          ? request.dispatchIfCurrent(Effect.void)
                          : Effect.void,
                    ),
                  ),
              }),
            );
          return;
        }
        // The ordinal is display metadata only: allocate.message appends a
        // random UUID, so a stale projection read here cannot collide ids.
        const messageId =
          request.messageId ??
          (yield* ids.allocate.message({
            threadId: request.threadId,
            ordinal: projection.messages.length + 1,
          }));
        const commandId = CommandId.make(`provider-continuation:${messageId}`);
        const dispatch = threads.dispatch({
          type: "message.dispatch",
          commandId,
          threadId: request.threadId,
          messageId,
          text: request.detail ?? CONTINUATION_MESSAGE_TEXT,
          notification: request.notification ?? {
            source: { kind: "background_task" },
            outcome: "updated",
            summary: "Background activity updated",
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          // "provider" marks an adapter-buffered wake, which ClaudeAdapterV2
          // detects to attach the buffered CLI output and drop this text. A
          // message_text wake has no buffered output, so it must not carry that
          // marker or the turn settles immediately having prompted nothing.
          creationSource: request.delivery === "message_text" ? "server" : "provider",
        });
        // The adapter's buffered wake has nowhere else to go once the
        // instance is off: drop it rather than warn, since nothing here
        // retries it either way. This catch sits outside dispatchIfCurrent so
        // an adapter that clears its own sticky offer flag on dispatch
        // failure (inside dispatchIfCurrent) observes the raw failure first.
        // Not every adapter self-clears that way, so the explicit callback is
        // called here too; clearIfCurrent implementations are idempotent, so
        // a source that already cleared is unaffected.
        const logInstanceDisabled = (
          error: ThreadManagementService.ThreadManagementProviderInstanceDisabledError,
        ) =>
          Effect.logInfo("orchestration-v2.provider-continuation.instance-disabled", {
            threadId: request.threadId,
            providerThreadId: request.providerThreadId,
            projectId: error.projectId,
            instanceId: error.instanceId,
          }).pipe(
            Effect.andThen(
              request.clearIfCurrent !== undefined ? request.clearIfCurrent() : Effect.void,
            ),
          );
        if (request.dispatchIfCurrent === undefined) {
          yield* dispatch.pipe(
            Effect.catchTags({
              ThreadManagementProviderInstanceDisabledError: logInstanceDisabled,
            }),
          );
          return;
        }
        yield* request.dispatchIfCurrent(dispatch).pipe(
          Effect.catchTags({
            ThreadManagementProviderInstanceDisabledError: logInstanceDisabled,
          }),
        );
      },
    );

    yield* requests.take.pipe(
      Effect.flatMap((request) =>
        Effect.gen(function* () {
          const completion = request.delegatedCompletion;
          const key =
            completion === undefined ? undefined : delegatedCompletionKey(request, completion);
          // Siblings can all offer the same persisted delivery before its message commits.
          // Keep one worker for that delivery, including while it backs off after a failure.
          const delivery = { offeredAgain: false };
          if (key !== undefined) {
            const existing = inFlight.get(key);
            if (existing !== undefined) {
              existing.offeredAgain = true;
              return;
            }
            inFlight.set(key, delivery);
          }
          const attempt = threadLocks
            .withLock(request.threadId, dispatchContinuation(request))
            .pipe(
              Effect.as(true),
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.provider-continuation.dispatch-failed", {
                  threadId: request.threadId,
                  providerThreadId: request.providerThreadId,
                  cause,
                }).pipe(Effect.as(false)),
              ),
            );
          yield* Effect.gen(function* () {
            let retryDelay = 100;
            while (true) {
              delivery.offeredAgain = false;
              if (yield* attempt) {
                // A new offer may have become valid after the in-flight read.
                if (delivery.offeredAgain) continue;
                return;
              }
              if (key === undefined) {
                // A plain wake has no retry, so release its source's offer latch.
                if (request.clearIfCurrent !== undefined) yield* request.clearIfCurrent();
                return;
              }
              // Recheck the persisted delivery on the next attempt, without holding the lock.
              yield* Effect.sleep(retryDelay);
              retryDelay = Math.min(retryDelay * 2, 5_000);
            }
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (key !== undefined) inFlight.delete(key);
              }),
            ),
            // Join the thread's lock queue before taking the next request.
            Effect.forkScoped({ startImmediately: true }),
          );
        }),
      ),
      Effect.forever,
      Effect.forkScoped,
    );
  }),
);
