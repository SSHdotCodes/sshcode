import {
  CommandId,
  isOverviewThreadId,
  type OrchestrationV2ThreadProjection,
  type MessageId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { expandAssistantCitationsForProvider } from "@t3tools/shared/assistantCitations";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import { forkParked } from "../serverActivation.ts";
import { isUndeliveredMailboxSteer } from "./NotificationMailbox.ts";
import { taskReference } from "./taskReference.ts";

const CONTINUATION_MESSAGE_TEXT = "Background task completed.";

/**
 * What a wake writes into the chat. A turn refuses a longer message than people may send, and the
 * agent's answer to the results would never be shown; the agent has a buffered wake's full text.
 */
function wakeText(detail: string): string {
  const text = expandAssistantCitationsForProvider(detail);
  if (text.length <= PROVIDER_SEND_TURN_MAX_INPUT_CHARS) return detail;
  const note = `\n\n[Shortened here from ${text.length.toLocaleString("en-US")} characters]`;
  let end = PROVIDER_SEND_TURN_MAX_INPUT_CHARS - note.length;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}${note}`;
}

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
      function* (
        request: ProviderContinuationRequests.ProviderContinuationRequest,
        offer: { messageId: MessageId | undefined; attempts: number },
      ) {
        if (request.textIsCurrent?.() === false || isOverviewThreadId(request.threadId)) {
          yield* (
            request.clearIfCurrent?.() ?? request.dispatchIfCurrent?.(Effect.void) ?? Effect.void
          );
          return;
        }
        const textWake =
          request.delivery === "message_text" && request.delegatedCompletion === undefined;
        // Reserve the id before reads so a prolonged projection outage still has
        // one identity in the abandonment log. Plain reads request no history.
        if (textWake)
          offer.messageId ??= yield* ids.allocate.message({
            threadId: request.threadId,
            ordinal: 1,
          });
        // A replay can arrive under the original command after a retry id committed.
        const checkMessage =
          textWake && (offer.attempts > 1 || request.messageId !== undefined)
            ? offer.messageId
            : undefined;
        const projection = yield* threads.getThreadRecords(
          request.threadId,
          ["messages", "runs", "providerTurns"],
          request.delegatedCompletion !== undefined
            ? { messageDelivery: request.delegatedCompletion }
            : {
                messageIds: checkMessage === undefined ? [] : [checkMessage],
                runIds: [],
                providerTurnAttemptIds: [],
              },
        );
        if (
          checkMessage !== undefined &&
          projection.messages.some((message) => message.id === checkMessage)
        ) {
          // A dispatch can commit and still fail to return its result.
          if (request.clearIfCurrent) yield* request.clearIfCurrent();
          return;
        }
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
        // A failed projection read inside dispatch can persist a rejected command.
        // Keep the message ID for the commit check, but give each attempt a fresh command.
        offer.messageId ??= yield* ids.allocate.message({
          threadId: request.threadId,
          ordinal: projection.messages.length + 1,
        });
        const messageId = offer.messageId;
        const commandId = CommandId.make(
          `provider-continuation:${messageId}${offer.attempts > 1 ? `:retry:${offer.attempts}` : ""}`,
        );
        const dispatch = threads.dispatch({
          type: "message.dispatch",
          commandId,
          threadId: request.threadId,
          messageId,
          text: wakeText(request.detail ?? CONTINUATION_MESSAGE_TEXT),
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
        // A disabled instance ends delivery. This catch sits outside dispatchIfCurrent so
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
          const delivery = { offeredAgain: false, messageId: request.messageId, attempts: 0 };
          const textWake = request.delivery === "message_text" && completion === undefined;
          let lastErrorClass = "timeout";
          let nextWarning = 0;
          if (key !== undefined) {
            const existing = inFlight.get(key);
            if (existing !== undefined) {
              existing.offeredAgain = true;
              return;
            }
            inFlight.set(key, delivery);
          }
          const dispatch = dispatchContinuation(request, delivery);
          const attempt = threadLocks
            .withLock(
              request.threadId,
              request.textIsCurrent === undefined
                ? dispatch
                : Effect.provideService(
                    dispatch,
                    ProviderContinuationRequests.TextWakeIsCurrent,
                    request.textIsCurrent,
                  ),
            )
            .pipe(
              Effect.as("done" as const),
              Effect.catchCause((cause) => {
                const tag = Option.getOrUndefined(Cause.findErrorOption(cause))?._tag;
                // Never consume a provider buffer twice. A self-contained text offer
                // can retry failed reads and writes, including a transient read
                // whose old command receipt now records rejection.
                const retry =
                  key !== undefined ||
                  (textWake &&
                    (tag === "OrchestratorProjectionError" ||
                      tag === "OrchestratorDispatchError" ||
                      tag === "IdAllocatorV2AllocationError"));
                return Effect.gen(function* () {
                  lastErrorClass = tag ?? "defect";
                  const now = yield* Clock.currentTimeMillis;
                  if (!textWake || now >= nextWarning) {
                    nextWarning = now + 60_000;
                    yield* Effect.logWarning(
                      "orchestration-v2.provider-continuation.dispatch-failed",
                      {
                        threadId: request.threadId,
                        providerThreadId: request.providerThreadId,
                        cause,
                      },
                    );
                  }
                  return retry ? ("retry" as const) : ("drop" as const);
                });
              }),
            );
          const deliver = Effect.gen(function* () {
            let retryDelay = 100;
            while (true) {
              delivery.offeredAgain = false;
              delivery.attempts++;
              const result = yield* attempt;
              if (result === "done") {
                // A new offer may have become valid after the in-flight read.
                if (delivery.offeredAgain) continue;
                return;
              }
              if (result === "drop") {
                if (request.clearIfCurrent !== undefined) yield* request.clearIfCurrent();
                return;
              }
              // Recheck the projection and current-offer guard outside the backoff.
              yield* Effect.sleep(retryDelay);
              retryDelay = Math.min(retryDelay * 2, 5_000);
            }
          });
          // Only self-contained text offers need this deadline. Delegated results
          // are already persisted and their worker must keep rechecking them.
          const bounded = !textWake
            ? deliver
            : deliver.pipe(
                Effect.timeoutOption("10 minutes"),
                Effect.flatMap((done) =>
                  Option.isSome(done)
                    ? Effect.void
                    : Effect.gen(function* () {
                        yield* Effect.logWarning(
                          "orchestration-v2.provider-continuation.abandoned",
                          {
                            threadId: request.threadId,
                            messageId: delivery.messageId ?? null,
                            attempts: delivery.attempts,
                            lastErrorClass,
                          },
                        );
                        if (request.clearIfCurrent) yield* request.clearIfCurrent();
                      }),
                ),
              );
          yield* bounded.pipe(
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
      // Startup recovery cancels outstanding turn starts, including new wakes.
      forkParked,
    );
  }),
);
