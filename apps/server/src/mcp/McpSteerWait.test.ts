import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2TurnItem,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import { liveThreadShell } from "./McpToolAccess.testkit.ts";
import { captureCallerSteer, raceWithSteer } from "./McpSteerWait.ts";

const threadId = ThreadId.make("thread:steer-wait");
const runId = RunId.make("run:steer-wait");
const scope: McpInvocationScope = {
  environmentId: EnvironmentId.make("environment:steer-wait"),
  requestNamespace: "steer-wait",
  thread: {
    threadId,
    providerSessionId: "steer-wait",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const steerEvent = (
  sequence: number,
  inputIntent = "steer",
  eventRunId = runId,
  eventThreadId = threadId,
  fields: Partial<Extract<OrchestrationV2TurnItem, { type: "user_message" }>> = {},
) =>
  ({
    sequence,
    event: {
      type: "turn-item.updated",
      threadId: eventThreadId,
      payload: {
        type: "user_message",
        runId: eventRunId,
        inputIntent,
        createdBy: "user",
        creationSource: "web",
        status: "completed",
        ...fields,
      },
    },
  }) as OrchestrationV2StoredEvent;

it.effect.each(["steer", "promoted_queued_to_steer"])(
  "ends a wait on a new %s and releases the waiting effect",
  (intent) =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
      const started = yield* Deferred.make<void>();
      const released = yield* Deferred.make<void>();
      const layer = Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadEventSequence: () => Effect.succeed(10),
        getThreadRecords: () => Effect.succeed({ turnItems: [] } as never),
        getThreadShell: () => Effect.succeed(liveThreadShell(threadId, { activeRunId: runId })),
        streamStoredEventsFrom: () => Stream.fromQueue(events),
      });
      yield* Effect.gen(function* () {
        const steer = yield* captureCallerSteer(scope);
        const waiting = yield* raceWithSteer(
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.ensuring(Deferred.succeed(released, undefined)),
          ),
          steer,
        ).pipe(Effect.forkChild);
        yield* Deferred.await(started);
        yield* Queue.offer(events, steerEvent(11, intent));
        assert.isTrue(Option.isNone(yield* Fiber.join(waiting)));
        yield* Deferred.await(released);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "replays a steer that arrives during tool setup, including a queued-message promotion",
  () =>
    Effect.gen(function* () {
      const history: OrchestrationV2StoredEvent[] = [steerEvent(10)];
      const layer = Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadEventSequence: () => Effect.succeed(10),
        getThreadRecords: () => Effect.succeed({ turnItems: [] } as never),
        getThreadShell: () => Effect.succeed(liveThreadShell(threadId, { activeRunId: runId })),
        streamStoredEventsFrom: (input) =>
          Stream.unwrap(
            Effect.sync(() =>
              Stream.fromIterable(
                history.filter((event) => event.sequence > (input?.afterSequence ?? 0)),
              ),
            ),
          ),
      });
      yield* Effect.gen(function* () {
        const steer = yield* captureCallerSteer(scope);
        history.push(steerEvent(11, "promoted_queued_to_steer"));
        assert.isTrue(Option.isNone(yield* raceWithSteer(Effect.never, steer)));
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("ignores old steers, queued inputs, other threads and other runs", () =>
  Effect.gen(function* () {
    const checked = yield* Deferred.make<void>();
    const layer = Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadEventSequence: () => Effect.succeed(10),
      getThreadRecords: () => Effect.succeed({ turnItems: [] } as never),
      getThreadShell: () => Effect.succeed(liveThreadShell(threadId, { activeRunId: runId })),
      streamStoredEventsFrom: () =>
        Stream.fromIterable([
          steerEvent(9),
          steerEvent(10, "promoted_queued_to_steer"),
          steerEvent(11, "queued_turn"),
          steerEvent(12, "steer", RunId.make("run:other")),
          steerEvent(13, "steer", runId, ThreadId.make("thread:other")),
        ]).pipe(Stream.ensuring(Deferred.succeed(checked, undefined))),
    });
    yield* Effect.gen(function* () {
      const steer = yield* captureCallerSteer(scope);
      const result = yield* raceWithSteer(Deferred.await(checked).pipe(Effect.as("done")), steer);
      assert.deepEqual(result, Option.some("done"));
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each(["client", "idle"])("keeps normal wait behavior for an %s caller", (kind) =>
  Effect.gen(function* () {
    const layer = Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadEventSequence: () => Effect.succeed(10),
      getThreadRecords: () => Effect.succeed({ turnItems: [] } as never),
      getThreadShell: () => Effect.succeed(liveThreadShell(threadId, { activeRunId: null })),
    });
    yield* Effect.gen(function* () {
      const steer = yield* captureCallerSteer(
        kind === "client" ? { ...scope, thread: undefined } : scope,
      );
      assert.deepEqual(yield* raceWithSteer(Effect.succeed("done"), steer), Option.some("done"));
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each(["pending", "old", "read", "clock moved back"] as const)(
  "a steer already on the active turn when the tool starts (%s)",
  (state) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const pending = {
        type: "user_message",
        runId,
        inputIntent: "steer",
        createdBy: "user",
        status: state === "read" ? "completed" : "pending",
        startedAt:
          state === "old"
            ? DateTime.subtract(now, { minutes: 1 })
            : state === "clock moved back"
              ? DateTime.add(now, { hours: 1 })
              : now,
        creationSource: "mobile",
      };
      const layer = Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadEventSequence: () => Effect.succeed(10),
        getThreadShell: () => Effect.succeed(liveThreadShell(threadId, { activeRunId: runId })),
        getThreadRecords: () => Effect.succeed({ turnItems: [pending] } as never),
        streamStoredEventsFrom: () => Stream.never,
      });
      const steer = yield* captureCallerSteer(scope).pipe(Effect.provide(layer));
      const waiter = yield* raceWithSteer(Effect.sleep("1 second"), steer).pipe(Effect.forkChild);
      yield* TestClock.adjust("1 second");
      assert.equal(Option.isNone(yield* Fiber.join(waiter)), state === "pending");
    }),
);

it.effect("an agent message or a delivery receipt does not interrupt a wait a second time", () =>
  Effect.gen(function* () {
    const layer = Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadEventSequence: () => Effect.succeed(10),
      getThreadShell: () => Effect.succeed(liveThreadShell(threadId, { activeRunId: runId })),
      getThreadRecords: () => Effect.succeed({ turnItems: [] } as never),
      streamStoredEventsFrom: () =>
        Stream.make(
          steerEvent(11, "steer", runId, threadId, { createdBy: "agent", creationSource: "mcp" }),
          steerEvent(12, "steer", runId, threadId, { steerDeliveryRunId: runId }),
          steerEvent(13, "steer", runId, threadId, { status: "cancelled" }),
        ),
    });
    const steer = yield* captureCallerSteer(scope).pipe(Effect.provide(layer));
    const waiter = yield* raceWithSteer(Effect.sleep("1 second"), steer).pipe(Effect.forkChild);
    yield* TestClock.adjust("1 second");
    assert.isTrue(Option.isSome(yield* Fiber.join(waiter)));
  }),
);

it.effect.each([
  { sender: "its lead", fields: { senderThreadId: ThreadId.make("lead") }, ends: true },
  {
    sender: "its lead on the other computer",
    fields: { remoteSenderThreadId: ThreadId.make("remote-lead") },
    ends: true,
  },
  { sender: "another chat", fields: { senderThreadId: ThreadId.make("peer") }, ends: false },
])("a message to a waiting subagent from $sender ends its wait: $ends", ({ fields, ends }) =>
  Effect.gen(function* () {
    const layer = Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadEventSequence: () => Effect.succeed(10),
      getThreadShell: () =>
        Effect.succeed({
          ...liveThreadShell(threadId, { activeRunId: runId }),
          lineage: {
            rootThreadId: ThreadId.make("lead"),
            parentThreadId: ThreadId.make("lead"),
            relationshipToParent: "subagent",
          },
        }),
      getThreadRecords: () => Effect.succeed({ turnItems: [] } as never),
      streamStoredEventsFrom: () =>
        Stream.make(
          steerEvent(11, "steer", runId, threadId, {
            createdBy: "agent",
            creationSource: "mcp",
            ...fields,
          }),
        ).pipe(Stream.concat(Stream.never)),
    });
    const steer = yield* captureCallerSteer(scope).pipe(Effect.provide(layer));
    const waiter = yield* raceWithSteer(Effect.sleep("1 second"), steer).pipe(Effect.forkChild);
    yield* TestClock.adjust("1 second");
    assert.equal(Option.isNone(yield* Fiber.join(waiter)), ends);
  }),
);
