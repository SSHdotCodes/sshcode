import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2Notification,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as TestClock from "effect/testing/TestClock";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { expandedCitationInputError } from "./CommandPolicy.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderContinuationService from "./ProviderContinuationService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import { taskReference } from "./taskReference.ts";

const threadId = ThreadId.make("thread-provider-continuation");
const providerThreadId = ProviderThreadId.make("provider-thread-continuation");
const driver = ProviderDriverKind.make("continuation-test");
const parentRunId = RunId.make("run-provider-continuation-parent");
const delegatedMessageId = MessageId.make("message-provider-continuation-delegated");
const projection = {
  thread: { archivedAt: null, deletedAt: null },
  messages: [],
  providerTurns: [],
} as unknown as OrchestrationV2ThreadProjection;

const request = (
  dispatchIfCurrent?: ProviderContinuationRequests.ProviderContinuationRequest["dispatchIfCurrent"],
  detail: string | null = null,
): ProviderContinuationRequests.ProviderContinuationRequest => ({
  threadId,
  providerThreadId,
  driver,
  detail,
  ...(dispatchIfCurrent === undefined ? {} : { dispatchIfCurrent }),
});

const delegatedProjection = (disposition: "open" | "stopped" | "disposed" = "open") =>
  ({
    ...projection,
    runs: [
      {
        id: parentRunId,
        delegatedCompletion: {
          disposition,
          nextGeneration: 2,
          delivery: {
            generation: 1,
            messageId: delegatedMessageId,
            taskIds: ["node-provider-continuation-first", "node-provider-continuation-second"],
          },
        },
      },
    ],
  }) as unknown as OrchestrationV2ThreadProjection;

const makeGuard = Effect.fnUntraced(function* (completed?: Deferred.Deferred<void>) {
  const generation = yield* Ref.make(0);
  const permit = yield* Semaphore.make(1);
  const capture = Effect.gen(function* () {
    const captured = yield* Ref.updateAndGet(generation, (value) => value + 1);
    return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      permit
        .withPermit(
          Effect.gen(function* () {
            if ((yield* Ref.get(generation)) !== captured) return Option.none();
            return Option.some(yield* effect);
          }),
        )
        .pipe(
          completed === undefined
            ? (effect) => effect
            : Effect.ensuring(Deferred.succeed(completed, undefined)),
        );
  });
  return {
    capture,
    invalidate: permit.withPermit(Ref.update(generation, (value) => value + 1)),
  };
});

function layerTest(input: {
  readonly dispatched: Queue.Queue<unknown>;
  readonly getThreadRecords: () => Effect.Effect<OrchestrationV2ThreadProjection>;
  readonly beforeDispatch?: (threadId: ThreadId) => Effect.Effect<void>;
}) {
  const layerThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadRecords: input.getThreadRecords,
    dispatch: (command) =>
      (
        ("threadId" in command ? input.beforeDispatch?.(command.threadId) : undefined) ??
        Effect.void
      ).pipe(Effect.andThen(Queue.offer(input.dispatched, command)), Effect.as({} as never)),
  });
  const layerWorker = ProviderContinuationService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(IdAllocator.layer, ProviderContinuationRequests.layer, layerThreads),
    ),
  );
  return Layer.merge(ProviderContinuationRequests.layer, layerWorker);
}

describe("ProviderContinuationService", () => {
  it.effect.each(["buffered", "message_text", "delegated"] as const)(
    "drops a %s continuation for Overview",
    (delivery) =>
      Effect.gen(function* () {
        const dispatched = yield* Queue.unbounded<unknown>();
        const outcome = yield* Deferred.make<"dropped" | "dispatched">();
        const overviewId = ThreadId.make("overview-continuation");
        yield* Effect.gen(function* () {
          const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
          yield* requests.offer({
            ...request(),
            threadId: overviewId,
            ...(delivery === "buffered" ? {} : { delivery: "message_text" as const }),
            ...(delivery === "delegated"
              ? {
                  delegatedCompletion: {
                    parentRunId,
                    generation: 1,
                    messageId: delegatedMessageId,
                  },
                }
              : {}),
            clearIfCurrent: () => Deferred.succeed(outcome, "dropped").pipe(Effect.asVoid),
          });
          assert.strictEqual(yield* Deferred.await(outcome), "dropped");
        }).pipe(
          Effect.provide(
            layerTest({
              dispatched,
              getThreadRecords: () => Effect.succeed(delegatedProjection()),
              beforeDispatch: () => Deferred.succeed(outcome, "dispatched").pipe(Effect.asVoid),
            }),
          ),
          Effect.scoped,
        );
      }),
  );

  it.effect("recovers an unaccepted persisted steer using the same delivery identity", () =>
    Effect.gen(function* () {
      const dispatched = yield* Queue.unbounded<unknown>();
      const original = delegatedProjection();
      const interruptedRunId = RunId.make("interrupted-mailbox-run");
      const recovered = {
        ...original,
        runs: [
          ...original.runs,
          {
            id: interruptedRunId,
            status: "interrupted",
            userMessageId: MessageId.make("original-user-input"),
          },
        ],
        messages: [
          {
            id: delegatedMessageId,
            runId: interruptedRunId,
            delegatedCompletion: { parentRunId, generation: 1, taskIds: [] },
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({
          threadId,
          providerThreadId,
          driver,
          detail: null,
          delivery: "message_text",
          delegatedCompletion: { parentRunId, generation: 1, messageId: delegatedMessageId },
        });
        const command = (yield* Queue.take(dispatched)) as {
          messageId: MessageId;
          delegatedCompletion: { generation: number; taskIds: readonly string[] };
        };
        assert.equal(command.messageId, delegatedMessageId);
        assert.equal(command.delegatedCompletion.generation, 1);
        assert.equal(command.delegatedCompletion.taskIds.length, 2);
      }).pipe(
        Effect.provide(
          layerTest({ dispatched, getThreadRecords: () => Effect.succeed(recovered) }),
        ),
        Effect.scoped,
      );
    }),
  );

  it.effect("marks an adapter-buffered wake with the provider creation source", () => {
    return Effect.gen(function* () {
      const dispatched = yield* Queue.unbounded<unknown>();
      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer(request());
        const command = (yield* Queue.take(dispatched)) as {
          readonly creationSource: string;
          readonly notification: OrchestrationV2Notification;
        };
        // ClaudeAdapterV2 keys on this to attach buffered CLI output.
        assert.equal(command.creationSource, "provider");
        assert.deepEqual(command.notification, {
          source: { kind: "background_task" },
          outcome: "updated",
          summary: "Background activity updated",
        });
      }).pipe(
        Effect.provide(
          layerTest({ dispatched, getThreadRecords: () => Effect.succeed(projection) }),
        ),
        Effect.scoped,
      );
    });
  });

  it.effect("shortens results too long for a message, so the turn that answers them runs", () => {
    return Effect.gen(function* () {
      const dispatched = yield* Queue.unbounded<unknown>();
      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const textFor = Effect.fnUntraced(function* (detail: string) {
          yield* requests.offer(request(undefined, detail));
          return ((yield* Queue.take(dispatched)) as { readonly text: string }).text;
        });
        const fits = "x".repeat(120_000);
        assert.strictEqual(yield* textFor(fits), fits);
        // The first cut lands inside an emoji, the second in front of one.
        for (const before of ["", "x"]) {
          const text = yield* textFor(`${before}${"🙂".repeat(80_000)}`);
          assert.isUndefined(expandedCitationInputError(text));
          assert.isTrue(text.isWellFormed());
          assert.match(text, /\n\n\[Shortened here from 160,00[01] characters\]$/);
        }
      }).pipe(
        Effect.provide(
          layerTest({ dispatched, getThreadRecords: () => Effect.succeed(projection) }),
        ),
        Effect.scoped,
      );
    });
  });

  it.effect("dispatches a wake under the message its adapter named", () => {
    return Effect.gen(function* () {
      const dispatched = yield* Queue.unbounded<unknown>();
      const messageId = MessageId.make("message-provider-continuation-adapter-named");
      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({ ...request(), messageId });
        const command = (yield* Queue.take(dispatched)) as { readonly messageId: MessageId };
        // The adapter matches the continuation run's message to the wake it holds.
        assert.equal(command.messageId, messageId);
      }).pipe(
        Effect.provide(
          layerTest({ dispatched, getThreadRecords: () => Effect.succeed(projection) }),
        ),
        Effect.scoped,
      );
    });
  });

  it.effect("delivers a message_text wake as a real prompt, not a buffered wake", () => {
    return Effect.gen(function* () {
      const dispatched = yield* Queue.unbounded<unknown>();
      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({
          threadId,
          providerThreadId,
          driver,
          detail: "Delegated task completed.",
          notification: {
            source: { kind: "monitor" },
            outcome: "updated",
            summary: "Monitor updated",
          },
          delivery: "message_text",
        });
        const command = (yield* Queue.take(dispatched)) as {
          readonly creationSource: string;
          readonly text: string;
          readonly notification: OrchestrationV2Notification;
        };
        // An app-owned child buffers nothing in the adapter, so this text is
        // the whole wake. Marking it "provider" would make ClaudeAdapterV2
        // drop it and settle the turn having prompted nothing.
        assert.notEqual(command.creationSource, "provider");
        assert.equal(command.creationSource, "server");
        assert.equal(command.text, "Delegated task completed.");
        assert.deepEqual(command.notification, {
          source: { kind: "monitor" },
          outcome: "updated",
          summary: "Monitor updated",
        });
      }).pipe(
        Effect.provide(
          layerTest({ dispatched, getThreadRecords: () => Effect.succeed(projection) }),
        ),
        Effect.scoped,
      );
    });
  });

  it.effect("clears the source's offer latch when a plain wake dispatch fails", () =>
    Effect.gen(function* () {
      const cleared = yield* Deferred.make<void>();
      const layerThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadRecords: () => Effect.succeed(projection),
        dispatch: (command) =>
          Effect.fail(
            new Orchestrator.OrchestratorDispatchError({
              commandId: CommandId.make(String(command.commandId)),
              commandType: command.type,
              cause: new Error("SQLITE_FULL: database or disk is full"),
            }),
          ),
      });
      const layerWorker = ProviderContinuationService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(IdAllocator.layer, ProviderContinuationRequests.layer, layerThreads),
        ),
      );
      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({
          ...request(),
          clearIfCurrent: () => Deferred.succeed(cleared, undefined),
        });
        yield* Deferred.await(cleared);
      }).pipe(
        Effect.provide(Layer.merge(ProviderContinuationRequests.layer, layerWorker)),
        Effect.scoped,
      );
    }),
  );

  it.effect("dispatches a current delegated completion as one server-owned queued message", () => {
    return Effect.gen(function* () {
      const dispatched = yield* Queue.unbounded<unknown>();
      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({
          threadId,
          providerThreadId,
          driver,
          detail: null,
          delivery: "message_text",
          delegatedCompletion: {
            parentRunId,
            generation: 1,
            messageId: delegatedMessageId,
          },
        });
        const command = (yield* Queue.take(dispatched)) as {
          readonly createdBy: string;
          readonly creationSource: string;
          readonly delegatedCompletion: {
            readonly generation: number;
            readonly parentRunId: RunId;
            readonly taskIds: ReadonlyArray<string>;
          };
          readonly dispatchMode: { readonly type: string };
          readonly messageId: MessageId;
          readonly text: string;
        };
        assert.equal(command.createdBy, "agent");
        assert.equal(command.creationSource, "server");
        assert.deepEqual(command.dispatchMode, { type: "queue_after_active" });
        assert.equal(command.messageId, delegatedMessageId);
        assert.equal(command.delegatedCompletion.parentRunId, parentRunId);
        assert.equal(command.delegatedCompletion.generation, 1);
        assert.deepEqual(command.delegatedCompletion.taskIds, [
          "node-provider-continuation-first",
          "node-provider-continuation-second",
        ]);
        assert.include(command.text, "task_status");
        assert.include(command.text, taskReference("node-provider-continuation-first"));
        assert.notInclude(command.text, "node-provider-continuation-first");
      }).pipe(
        Effect.provide(
          layerTest({
            dispatched,
            getThreadRecords: () => Effect.succeed(delegatedProjection()),
          }),
        ),
        Effect.scoped,
      );
    });
  });

  it.effect("retries a delegated completion after a transient dispatch failure", () => {
    return Effect.gen(function* () {
      const attempts = yield* Ref.make(0);
      const dispatched = yield* Queue.unbounded<unknown>();
      const layerThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadRecords: () => Effect.succeed(delegatedProjection()),
        dispatch: (command) =>
          Ref.getAndUpdate(attempts, (count) => count + 1).pipe(
            Effect.flatMap((attempt) =>
              attempt === 0
                ? Effect.fail(new Error("simulated transient dispatch failure") as never)
                : Queue.offer(dispatched, command).pipe(Effect.as({} as never)),
            ),
          ),
      });
      const layerWorker = ProviderContinuationService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(IdAllocator.layer, ProviderContinuationRequests.layer, layerThreads),
        ),
      );

      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({
          threadId,
          providerThreadId,
          driver,
          detail: null,
          delivery: "message_text",
          delegatedCompletion: {
            parentRunId,
            generation: 1,
            messageId: delegatedMessageId,
          },
        });
        yield* Effect.yieldNow;
        assert.equal(yield* Ref.get(attempts), 1);
        assert.isTrue(Option.isNone(yield* Queue.poll(dispatched)));

        yield* TestClock.adjust("100 millis");
        const command = (yield* Queue.take(dispatched)) as {
          readonly messageId: MessageId;
        };
        assert.equal(command.messageId, delegatedMessageId);
        assert.equal(yield* Ref.get(attempts), 2);
      }).pipe(
        Effect.provide(Layer.merge(ProviderContinuationRequests.layer, layerWorker)),
        Effect.scoped,
      );
    });
  });

  it.effect("backs off repeated delegated completion dispatch failures", () => {
    return Effect.gen(function* () {
      const attempts = yield* Ref.make(0);
      const disposition = yield* Ref.make<"open" | "disposed">("open");
      const layerThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadRecords: () =>
          Ref.get(disposition).pipe(Effect.map((state) => delegatedProjection(state))),
        dispatch: () =>
          Ref.update(attempts, (count) => count + 1).pipe(
            Effect.andThen(Effect.fail(new Error("simulated persistent failure") as never)),
          ),
      });
      const layerWorker = ProviderContinuationService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(IdAllocator.layer, ProviderContinuationRequests.layer, layerThreads),
        ),
      );

      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({
          threadId,
          providerThreadId,
          driver,
          detail: null,
          delivery: "message_text",
          delegatedCompletion: {
            parentRunId,
            generation: 1,
            messageId: delegatedMessageId,
          },
        });
        yield* Effect.yieldNow;
        assert.equal(yield* Ref.get(attempts), 1);

        yield* TestClock.adjust("100 millis");
        yield* Effect.yieldNow;
        assert.equal(yield* Ref.get(attempts), 2);
        yield* TestClock.adjust("199 millis");
        yield* Effect.yieldNow;
        assert.equal(yield* Ref.get(attempts), 2);
        yield* TestClock.adjust("1 millis");
        yield* Effect.yieldNow;
        assert.equal(yield* Ref.get(attempts), 3);

        yield* Ref.set(disposition, "disposed");
        yield* TestClock.adjust("400 millis");
      }).pipe(
        Effect.provide(Layer.merge(ProviderContinuationRequests.layer, layerWorker)),
        Effect.scoped,
      );
    });
  });

  it.effect("shares one backed-off retry across 70 offers of the same delivery", () =>
    Effect.gen(function* () {
      const attempts = yield* Ref.make(0);
      const dispatched = yield* Queue.unbounded<string>();
      const layerThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadRecords: () => Effect.succeed(delegatedProjection()),
        dispatch: (command) => {
          if (command.type !== "message.dispatch" || command.delegatedCompletion === undefined) {
            return Queue.offer(dispatched, "unrelated").pipe(Effect.as({} as never));
          }
          return Ref.getAndUpdate(attempts, (count) => count + 1).pipe(
            Effect.flatMap((attempt) =>
              attempt === 0
                ? Effect.fail(new Error("simulated transient dispatch failure") as never)
                : Queue.offer(dispatched, "completion").pipe(Effect.as({} as never)),
            ),
          );
        },
      });
      const layerWorker = ProviderContinuationService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(IdAllocator.layer, ProviderContinuationRequests.layer, layerThreads),
        ),
      );
      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const completion = {
          ...request(),
          delivery: "message_text" as const,
          delegatedCompletion: { parentRunId, generation: 1, messageId: delegatedMessageId },
        };
        for (let i = 0; i < 70; i += 1) yield* requests.offer(completion);
        yield* requests.offer(request());
        assert.equal(yield* Queue.take(dispatched), "unrelated");
        assert.equal(yield* Ref.get(attempts), 1);

        yield* TestClock.adjust("100 millis");
        assert.equal(yield* Queue.take(dispatched), "completion");
        assert.equal(yield* Ref.get(attempts), 2);
      }).pipe(
        Effect.provide(Layer.merge(ProviderContinuationRequests.layer, layerWorker)),
        Effect.scoped,
      );
    }),
  );

  it.effect("resets delegated completion retry backoff after archive or deletion", () => {
    return Effect.gen(function* () {
      for (const barrier of ["archivedAt", "deletedAt"] as const) {
        const attempts = yield* Ref.make(0);
        const blockedRequestDropped = yield* Deferred.make<void>();
        const state = yield* Ref.make<"open" | "blocked" | "disposed">("open");
        const layerThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: () =>
            Effect.gen(function* () {
              const currentState = yield* Ref.get(state);
              if (currentState === "blocked")
                yield* Deferred.succeed(blockedRequestDropped, undefined);
              return {
                ...delegatedProjection(currentState === "disposed" ? "disposed" : "open"),
                thread: {
                  ...projection.thread,
                  [barrier]:
                    currentState === "blocked"
                      ? DateTime.makeUnsafe("2026-08-05T00:00:00.000Z")
                      : null,
                },
              };
            }),
          dispatch: () =>
            Ref.update(attempts, (count) => count + 1).pipe(
              Effect.andThen(Effect.fail(new Error("simulated persistent failure") as never)),
            ),
        });
        const layerWorker = ProviderContinuationService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(IdAllocator.layer, ProviderContinuationRequests.layer, layerThreads),
          ),
        );
        const completionRequest = {
          threadId,
          providerThreadId,
          driver,
          detail: null,
          delivery: "message_text" as const,
          delegatedCompletion: {
            parentRunId,
            generation: 1,
            messageId: delegatedMessageId,
          },
        };

        yield* Effect.gen(function* () {
          const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
          yield* requests.offer(completionRequest);
          yield* Effect.yieldNow;
          assert.equal(yield* Ref.get(attempts), 1);

          yield* Ref.set(state, "blocked");
          yield* TestClock.adjust("100 millis");
          yield* Deferred.await(blockedRequestDropped);
          yield* Effect.yieldNow;
          assert.equal(yield* Ref.get(attempts), 1);

          yield* Ref.set(state, "open");
          yield* requests.offer(completionRequest);
          yield* Effect.yieldNow;
          assert.equal(yield* Ref.get(attempts), 2);
          yield* TestClock.adjust("99 millis");
          yield* Effect.yieldNow;
          assert.equal(yield* Ref.get(attempts), 2);
          yield* TestClock.adjust("1 millis");
          yield* Effect.yieldNow;
          assert.equal(yield* Ref.get(attempts), 3);

          yield* Ref.set(state, "disposed");
          yield* TestClock.adjust("200 millis");
        }).pipe(
          Effect.provide(Layer.merge(ProviderContinuationRequests.layer, layerWorker)),
          Effect.scoped,
        );
      }
    });
  });

  it.effect("drops a delegated completion retry after its delivery closes", () => {
    return Effect.gen(function* () {
      const attempts = yield* Ref.make(0);
      const disposition = yield* Ref.make<"open" | "disposed">("open");
      const layerThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadRecords: () =>
          Ref.get(disposition).pipe(Effect.map((state) => delegatedProjection(state))),
        dispatch: () =>
          Ref.update(attempts, (count) => count + 1).pipe(
            Effect.andThen(Effect.fail(new Error("simulated dispatch failure") as never)),
          ),
      });
      const layerWorker = ProviderContinuationService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(IdAllocator.layer, ProviderContinuationRequests.layer, layerThreads),
        ),
      );

      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({
          threadId,
          providerThreadId,
          driver,
          detail: null,
          delivery: "message_text",
          delegatedCompletion: {
            parentRunId,
            generation: 1,
            messageId: delegatedMessageId,
          },
        });
        yield* Effect.yieldNow;
        assert.equal(yield* Ref.get(attempts), 1);

        yield* Ref.set(disposition, "disposed");
        yield* TestClock.adjust("100 millis");
        yield* Effect.yieldNow;
        assert.equal(yield* Ref.get(attempts), 1);
      }).pipe(
        Effect.provide(Layer.merge(ProviderContinuationRequests.layer, layerWorker)),
        Effect.scoped,
      );
    });
  });

  it.effect(
    "a project-disabled instance refuses a delegated-completion wake exactly once, disposes it, and never retries",
    () => {
      return Effect.gen(function* () {
        const attempts = yield* Ref.make(0);
        const cleared = yield* Ref.make(false);
        const acknowledged = yield* Queue.unbounded<unknown>();
        const layerThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: () => Effect.succeed(delegatedProjection()),
          dispatch: (command) => {
            if ((command as { type: string }).type === "message.dispatch") {
              return Ref.update(attempts, (count) => count + 1).pipe(
                Effect.andThen(
                  Effect.fail(
                    new ThreadManagementService.ThreadManagementProviderInstanceDisabledError({
                      projectId: ProjectId.make("project-provider-continuation-disabled"),
                      instanceId: ProviderInstanceId.make(
                        "instance-provider-continuation-disabled",
                      ),
                    }) as never,
                  ),
                ),
              );
            }
            return Queue.offer(acknowledged, command).pipe(Effect.as({} as never));
          },
        });
        const layerWorker = ProviderContinuationService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(IdAllocator.layer, ProviderContinuationRequests.layer, layerThreads),
          ),
        );

        yield* Effect.gen(function* () {
          const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
          yield* requests.offer({
            threadId,
            providerThreadId,
            driver,
            detail: null,
            delivery: "message_text",
            clearIfCurrent: () => Ref.set(cleared, true),
            delegatedCompletion: {
              parentRunId,
              generation: 1,
              messageId: delegatedMessageId,
            },
          });
          yield* Effect.yieldNow;
          assert.equal(yield* Ref.get(attempts), 1);
          assert.isTrue(yield* Ref.get(cleared));

          // The refused delivery is disposed task by task, so the cohort's
          // delivery is consumed instead of left open.
          const acknowledgements = (yield* Queue.takeAll(acknowledged)) as ReadonlyArray<{
            type: string;
            taskId: string;
          }>;
          assert.deepEqual(
            acknowledgements.map((command) => command.taskId),
            ["node-provider-continuation-first", "node-provider-continuation-second"],
          );
          for (const command of acknowledgements) {
            assert.equal(command.type, "delegated_task.completion-delivery.dispose");
          }

          // A refusal is terminal: no backoff timer is pending behind it,
          // so no further dispatch attempt can ever land.
          yield* TestClock.adjust("1 hour");
          yield* Effect.yieldNow;
          assert.equal(yield* Ref.get(attempts), 1);
          assert.equal(yield* Queue.size(acknowledged), 0);
        }).pipe(
          Effect.provide(Layer.merge(ProviderContinuationRequests.layer, layerWorker)),
          Effect.scoped,
        );
      });
    },
  );

  it.effect(
    "clears the adapter's sticky continuation flag when a non-delegated wake is refused",
    () => {
      return Effect.gen(function* () {
        const requested = yield* Ref.make(true);
        const layerThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: () => Effect.succeed(projection),
          dispatch: () =>
            Effect.fail(
              new ThreadManagementService.ThreadManagementProviderInstanceDisabledError({
                projectId: ProjectId.make("project-provider-continuation-disabled"),
                instanceId: ProviderInstanceId.make("instance-provider-continuation-disabled"),
              }) as never,
            ),
        });
        const layerWorker = ProviderContinuationService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(IdAllocator.layer, ProviderContinuationRequests.layer, layerThreads),
          ),
        );

        // Mirrors the ACP adapter's own dispatchIfCurrent: on a failed effect
        // it clears its sticky "continuation requested" flag before
        // re-raising. If this service pre-recovered the failure before
        // handing the effect here, this flag would stay stuck set and
        // hasPendingBackgroundWork would never clear.
        const dispatchIfCurrent = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          Effect.gen(function* () {
            const exit = yield* Effect.exit(effect);
            if (Exit.isFailure(exit)) {
              yield* Ref.set(requested, false);
              return yield* Effect.failCause(exit.cause);
            }
            return Option.some(exit.value);
          });

        yield* Effect.gen(function* () {
          const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
          yield* requests.offer(request(dispatchIfCurrent));
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          assert.isFalse(
            yield* Ref.get(requested),
            "a disabled instance must still clear the adapter's sticky offer flag",
          );
        }).pipe(
          Effect.provide(Layer.merge(ProviderContinuationRequests.layer, layerWorker)),
          Effect.scoped,
        );
      });
    },
  );

  it.effect(
    "clears a sticky continuation offer for an adapter whose dispatchIfCurrent does not self-clear on failure",
    () => {
      return Effect.gen(function* () {
        const wakeHeld = yield* Ref.make(true);
        const layerThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: () => Effect.succeed(projection),
          dispatch: () =>
            Effect.fail(
              new ThreadManagementService.ThreadManagementProviderInstanceDisabledError({
                projectId: ProjectId.make("project-provider-continuation-disabled"),
                instanceId: ProviderInstanceId.make("instance-provider-continuation-disabled"),
              }) as never,
            ),
        });
        const layerWorker = ProviderContinuationService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(IdAllocator.layer, ProviderContinuationRequests.layer, layerThreads),
          ),
        );

        // Mirrors the Muse adapter: dispatchIfCurrent forwards the dispatch
        // effect without any failure handling of its own (unlike ACP or Pi),
        // so only the explicit clearIfCurrent callback can clear the sticky
        // "wake held" flag. Without it, a disabled instance leaves the flag
        // set forever and no later background turn is ever offered.
        const dispatchIfCurrent = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          Effect.asSome(effect);

        yield* Effect.gen(function* () {
          const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
          yield* requests.offer({
            ...request(dispatchIfCurrent),
            clearIfCurrent: () => Ref.set(wakeHeld, false),
          });
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          assert.isFalse(
            yield* Ref.get(wakeHeld),
            "a disabled instance must clear the offer via the explicit callback " +
              "when the adapter itself does not clear on dispatch failure",
          );
        }).pipe(
          Effect.provide(Layer.merge(ProviderContinuationRequests.layer, layerWorker)),
          Effect.scoped,
        );
      });
    },
  );

  it.effect("keeps a Grok delegated completion queued instead of restarting active work", () => {
    return Effect.gen(function* () {
      const dispatched = yield* Queue.unbounded<unknown>();
      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({
          threadId,
          providerThreadId,
          driver: ProviderDriverKind.make("grok"),
          detail: null,
          delivery: "message_text",
          delegatedCompletion: {
            parentRunId,
            generation: 1,
            messageId: delegatedMessageId,
          },
        });
        const command = (yield* Queue.take(dispatched)) as {
          readonly dispatchMode: { readonly type: string };
        };
        assert.deepEqual(command.dispatchMode, { type: "queue_after_active" });
      }).pipe(
        Effect.provide(
          layerTest({
            dispatched,
            getThreadRecords: () => Effect.succeed(delegatedProjection()),
          }),
        ),
        Effect.scoped,
      );
    });
  });

  it.effect(
    "drops stopped and disposed delegated completions instead of reviving them after recovery",
    () => {
      return Effect.gen(function* () {
        for (const disposition of ["stopped", "disposed"] as const) {
          const dispatched = yield* Queue.unbounded<unknown>();
          yield* Effect.gen(function* () {
            const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
            yield* requests.offer({
              threadId,
              providerThreadId,
              driver,
              detail: null,
              delivery: "message_text",
              delegatedCompletion: {
                parentRunId,
                generation: 1,
                messageId: delegatedMessageId,
              },
            });
            yield* Effect.yieldNow;
            yield* Effect.yieldNow;
            assert.isTrue(Option.isNone(yield* Queue.poll(dispatched)));
          }).pipe(
            Effect.provide(
              layerTest({
                dispatched,
                getThreadRecords: () => Effect.succeed(delegatedProjection(disposition)),
              }),
            ),
            Effect.scoped,
          );
        }
      });
    },
  );

  it.effect("does not redispatch a persisted delegated completion message during recovery", () => {
    return Effect.gen(function* () {
      const dispatched = yield* Queue.unbounded<unknown>();
      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({
          threadId,
          providerThreadId,
          driver,
          detail: null,
          delivery: "message_text",
          delegatedCompletion: {
            parentRunId,
            generation: 1,
            messageId: delegatedMessageId,
          },
        });
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.isTrue(Option.isNone(yield* Queue.poll(dispatched)));
      }).pipe(
        Effect.provide(
          layerTest({
            dispatched,
            getThreadRecords: () =>
              Effect.succeed({
                ...delegatedProjection(),
                messages: [{ id: delegatedMessageId }],
              } as unknown as OrchestrationV2ThreadProjection),
          }),
        ),
        Effect.scoped,
      );
    });
  });

  it.effect("drops archived and deleted delegated completions during recovery", () => {
    return Effect.gen(function* () {
      for (const barrier of ["archivedAt", "deletedAt"] as const) {
        const dispatched = yield* Queue.unbounded<unknown>();
        yield* Effect.gen(function* () {
          const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
          yield* requests.offer({
            threadId,
            providerThreadId,
            driver,
            detail: null,
            delivery: "message_text",
            delegatedCompletion: {
              parentRunId,
              generation: 1,
              messageId: delegatedMessageId,
            },
          });
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          assert.isTrue(Option.isNone(yield* Queue.poll(dispatched)));
        }).pipe(
          Effect.provide(
            layerTest({
              dispatched,
              getThreadRecords: () =>
                Effect.succeed({
                  ...delegatedProjection(),
                  thread: {
                    ...projection.thread,
                    [barrier]: DateTime.makeUnsafe("2026-08-03T00:00:00.000Z"),
                  },
                } as unknown as OrchestrationV2ThreadProjection),
            }),
          ),
          Effect.scoped,
        );
      }
    });
  });

  it.effect("dispatches a current request exactly once", () => {
    return Effect.gen(function* () {
      const dispatched = yield* Queue.unbounded<unknown>();
      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer(request());
        yield* Queue.take(dispatched);
        yield* Effect.yieldNow;
        assert.isTrue(Option.isNone(yield* Queue.poll(dispatched)));
      }).pipe(
        Effect.provide(
          layerTest({ dispatched, getThreadRecords: () => Effect.succeed(projection) }),
        ),
        Effect.scoped,
      );
    });
  });

  it.effect("queues a continuation behind an active user run", () => {
    return Effect.gen(function* () {
      const dispatched = yield* Queue.unbounded<unknown>();
      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer(request());
        const command = yield* Queue.take(dispatched);
        assert.deepEqual((command as { readonly dispatchMode?: unknown }).dispatchMode, {
          type: "queue_after_active",
        });
      }).pipe(
        Effect.provide(
          layerTest({ dispatched, getThreadRecords: () => Effect.succeed(projection) }),
        ),
        Effect.scoped,
      );
    });
  });

  it.effect("drops a request invalidated before dispatch", () => {
    return Effect.gen(function* () {
      const dispatched = yield* Queue.unbounded<unknown>();
      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const guard = yield* makeGuard();
        const dispatchIfCurrent = yield* guard.capture;
        yield* guard.invalidate;
        yield* requests.offer(request(dispatchIfCurrent));
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.isTrue(Option.isNone(yield* Queue.poll(dispatched)));
      }).pipe(
        Effect.provide(
          layerTest({ dispatched, getThreadRecords: () => Effect.succeed(projection) }),
        ),
        Effect.scoped,
      );
    });
  });

  it.effect("drops a request invalidated while projection is blocked", () => {
    return Effect.gen(function* () {
      const dispatched = yield* Queue.unbounded<unknown>();
      const projectionEntered = yield* Deferred.make<void>();
      const releaseProjection = yield* Deferred.make<void>();
      const guardCompleted = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const guard = yield* makeGuard(guardCompleted);
        const dispatchIfCurrent = yield* guard.capture;
        yield* requests.offer(request(dispatchIfCurrent));
        yield* Deferred.await(projectionEntered);
        yield* guard.invalidate;
        yield* Deferred.succeed(releaseProjection, undefined);
        yield* Deferred.await(guardCompleted);
        assert.isTrue(Option.isNone(yield* Queue.poll(dispatched)));
      }).pipe(
        Effect.provide(
          layerTest({
            dispatched,
            getThreadRecords: () =>
              Deferred.succeed(projectionEntered, undefined).pipe(
                Effect.andThen(Deferred.await(releaseProjection)),
                Effect.as(projection),
              ),
          }),
        ),
        Effect.scoped,
      );
    });
  });

  it.effect("does not revive an old request when a later generation is current", () => {
    return Effect.gen(function* () {
      const dispatched = yield* Queue.unbounded<unknown>();
      const firstProjectionEntered = yield* Deferred.make<void>();
      const releaseFirstProjection = yield* Deferred.make<void>();
      let projectionCalls = 0;
      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const guard = yield* makeGuard();
        const first = yield* guard.capture;
        yield* requests.offer(request(first, "A"));
        yield* Deferred.await(firstProjectionEntered);
        const second = yield* guard.capture;
        yield* requests.offer(request(second, "B"));
        yield* Deferred.succeed(releaseFirstProjection, undefined);
        const command = yield* Queue.take(dispatched);
        assert.equal((command as { readonly text?: unknown }).text, "B");
        yield* Effect.yieldNow;
        assert.isTrue(Option.isNone(yield* Queue.poll(dispatched)));
      }).pipe(
        Effect.provide(
          layerTest({
            dispatched,
            getThreadRecords: () => {
              projectionCalls += 1;
              return projectionCalls === 1
                ? Deferred.succeed(firstProjectionEntered, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseFirstProjection)),
                    Effect.as(projection),
                  )
                : Effect.succeed(projection);
            },
          }),
        ),
        Effect.scoped,
      );
    });
  });

  it.effect("clears a sticky continuation offer when its thread is archived", () => {
    return Effect.gen(function* () {
      const dispatched = yield* Queue.unbounded<unknown>();
      const cleared = yield* Ref.make(false);
      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({
          ...request(),
          clearIfCurrent: () => Ref.set(cleared, true),
        });
        for (let attempt = 0; attempt < 20 && !(yield* Ref.get(cleared)); attempt += 1) {
          yield* Effect.yieldNow;
        }
        assert.isTrue(yield* Ref.get(cleared));
        assert.isTrue(Option.isNone(yield* Queue.poll(dispatched)));
      }).pipe(
        Effect.provide(
          layerTest({
            dispatched,
            getThreadRecords: () =>
              Effect.succeed({
                ...projection,
                thread: {
                  ...projection.thread,
                  archivedAt: DateTime.makeUnsafe("2026-07-20T00:00:00.000Z"),
                },
              }),
          }),
        ),
        Effect.scoped,
      );
    });
  });
  it.effect(
    "a wake held by another thread's parent lock does not delay other threads' wakes",
    () => {
      return Effect.gen(function* () {
        const dispatched = yield* Queue.unbounded<unknown>();
        const blockedChildId = ThreadId.make("thread-provider-continuation-blocked-child");
        const dispatchedAt = new Map<ThreadId, number>();
        yield* Effect.gen(function* () {
          const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
          yield* requests.offer({ ...request(), threadId: blockedChildId });
          yield* requests.offer(request());
          yield* TestClock.adjust("10 minutes");
          yield* Queue.take(dispatched);
          yield* Queue.take(dispatched);
          assert.equal(dispatchedAt.get(blockedChildId), 10 * 60 * 1000);
          assert.equal(dispatchedAt.get(threadId), 0);
        }).pipe(
          Effect.provide(
            layerTest({
              dispatched,
              getThreadRecords: () => Effect.succeed(projection),
              // Models the child's message intake waiting on its coordinator's dispatch lock.
              beforeDispatch: (dispatchThreadId) =>
                (dispatchThreadId === blockedChildId
                  ? Effect.sleep("10 minutes")
                  : Effect.void
                ).pipe(
                  Effect.andThen(Clock.currentTimeMillis),
                  Effect.map((now) => void dispatchedAt.set(dispatchThreadId, now)),
                ),
            }),
          ),
          Effect.scoped,
        );
      });
    },
  );
});

it.effect.each(["retry", "archive", "abandon", "committed"] as const)(
  "handles a native child's final message after a transient error (%s)",
  (afterFailure) =>
    Effect.gen(function* () {
      const dispatched = yield* Queue.unbounded<unknown>();
      const firstAttempt = yield* Deferred.make<void>();
      const attempted: Array<{ commandId: CommandId; messageId: MessageId }> = [];
      let archived = false;
      let acknowledgements = 0;
      const warnings: unknown[] = [];
      const abandoned: unknown[] = [];
      const logger = Logger.make(({ message }) => {
        if (!Array.isArray(message)) return;
        if (message[0] === "orchestration-v2.provider-continuation.dispatch-failed")
          warnings.push(message[1]);
        if (message[0] === "orchestration-v2.provider-continuation.abandoned")
          abandoned.push(message[1]);
      });
      const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadRecords: () =>
          Effect.succeed(
            afterFailure === "committed" && attempted.length > 0
              ? ({
                  ...projection,
                  messages: [{ id: attempted[0]!.messageId }],
                } as unknown as OrchestrationV2ThreadProjection)
              : archived
                ? {
                    ...projection,
                    thread: {
                      ...projection.thread,
                      archivedAt: DateTime.makeUnsafe("2026-08-03T00:00:00.000Z"),
                    },
                  }
                : projection,
          ),
        dispatch: (command) =>
          Effect.gen(function* () {
            if (command.type !== "message.dispatch")
              return yield* Effect.die("Expected message.dispatch");
            attempted.push({ commandId: command.commandId, messageId: command.messageId });
            if (attempted.length <= 2 || afterFailure === "abandon") {
              yield* Deferred.succeed(firstAttempt, undefined);
              return yield* new Orchestrator.OrchestratorProjectionError({ threadId });
            }
            yield* Queue.offer(dispatched, command);
            return { sequence: 1, storedEvents: [] };
          }),
      });
      const worker = ProviderContinuationService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            ProviderContinuationRequests.layer,
            threads,
            Logger.layer([logger]),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const wake = {
          ...request(),
          driver: ProviderDriverKind.make("codex"),
          delivery: "message_text",
          detail: "Native result",
        } as const;
        if (afterFailure === "committed") {
          yield* requests.offer({
            ...wake,
            clearIfCurrent: () =>
              Effect.sync(() => {
                acknowledgements++;
              }),
          });
          yield* Deferred.await(firstAttempt);
          yield* TestClock.adjust("1 second");
          assert.equal(attempted.length, 1);
          assert.equal(acknowledgements, 1);
          return;
        }
        yield* requests.offer(wake);
        yield* Deferred.await(firstAttempt);
        yield* TestClock.adjust("150 millis");
        assert.lengthOf(attempted, 2, "the offer must still be retrying before archive");
        assert.equal(attempted[0]?.messageId, attempted[1]?.messageId);
        assert.notEqual(attempted[0]?.commandId, attempted[1]?.commandId);
        if (afterFailure === "archive") archived = true;
        if (afterFailure === "abandon") {
          yield* TestClock.adjust("599 seconds");
          assert.lengthOf(abandoned, 0);
          yield* TestClock.adjust("1 second");
          const count = attempted.length;
          assert.isAbove(count, 2);
          assert.deepEqual(abandoned, [
            {
              threadId,
              messageId: attempted[0]!.messageId,
              attempts: count,
              lastErrorClass: "OrchestratorProjectionError",
            },
          ]);
          assert.isAtLeast(warnings.length, 1);
          assert.isAtMost(warnings.length, 10);
          yield* TestClock.adjust("20 minutes");
          assert.lengthOf(abandoned, 1);
          assert.lengthOf(attempted, count);
          return;
        }
        yield* TestClock.adjust("1 minute");
        assert.equal(attempted.length, afterFailure === "archive" ? 2 : 3);
        assert.equal(yield* Queue.size(dispatched), afterFailure === "archive" ? 0 : 1);
      }).pipe(
        Effect.provide(Layer.merge(ProviderContinuationRequests.layer, worker)),
        Effect.scoped,
      );
    }),
);
