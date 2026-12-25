import { ProviderThreadId, ProviderTurnId, MessageId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import type { AcpAdapterV2ExtensionContext } from "./adapter.ts";
import {
  MID_TURN_DRAIN_METHOD,
  MID_TURN_SEND_NOW_METHOD,
  makeAcpMidTurnQueue,
} from "./midTurnQueue.ts";

type Handler = (params: { sessionId: string }) => Effect.Effect<{
  items: ReadonlyArray<{
    content: ReadonlyArray<{ type: string; text: string }>;
    displayText: string;
  }>;
  hasQueuedPrompt: boolean;
}>;

const setup = (nudge: Effect.Effect<void> = Effect.void) =>
  Effect.gen(function* () {
    const queue = yield* makeAcpMidTurnQueue;
    const nudges: string[] = [];
    let handler: Handler | undefined;
    const runtime = {
      request: (method: string) =>
        Effect.sync(() => {
          nudges.push(method);
          return {};
        }).pipe(Effect.andThen(nudge)),
      handleExtRequest: (method: string, _payload: unknown, registered: Handler) =>
        Effect.sync(() => {
          assert.equal(method, MID_TURN_DRAIN_METHOD);
          handler = registered;
        }),
    };
    const read: string[] = [];
    yield* queue.registerExtensions({
      runtime,
      steerRead: ({ messageId }: { readonly messageId: string }) =>
        Effect.sync(() => void read.push(messageId)),
    } as unknown as AcpAdapterV2ExtensionContext);
    const settled = yield* Deferred.make<void>();
    const turnOver = { await: Deferred.await(settled), isDone: Deferred.isDone(settled) };
    const steer = (text: string, toolRunning = false) =>
      queue.steer({
        runtime: runtime as never,
        sessionId: "session",
        text,
        messageId: MessageId.make(`message:${text}`),
        providerTurnId: ProviderTurnId.make("turn"),
        providerThreadId: ProviderThreadId.make("thread"),
        toolRunning,
        turnOver,
      });
    const drain = () => handler!({ sessionId: "session" });
    return { steer, drain, settled, nudges, read };
  });

describe("ACP mid-turn queue", () => {
  it.effect("hands a steer to the agent's next drain after nudging it", () =>
    Effect.gen(function* () {
      const { steer, drain, nudges, read } = yield* setup();
      yield* drain();
      yield* steer("use tabs");
      assert.deepEqual(nudges, [MID_TURN_SEND_NOW_METHOD]);
      assert.deepEqual(read, []);
      assert.deepEqual(yield* drain(), {
        items: [{ content: [{ type: "text", text: "use tabs" }], displayText: "use tabs" }],
        hasQueuedPrompt: false,
      });
      assert.deepEqual(read, ["message:use tabs"]);
      assert.deepEqual((yield* drain()).items, []);
      assert.deepEqual(read, ["message:use tabs"]);
    }),
  );

  it.effect("waits for a running tool instead of nudging, which would cancel the tool", () =>
    Effect.gen(function* () {
      const { steer, drain, nudges, read } = yield* setup();
      yield* steer("after the build", true);
      yield* TestClock.adjust("10 minutes");
      assert.deepEqual(nudges, []);
      assert.deepEqual(
        (yield* drain()).items.map((item) => item.displayText),
        ["after the build"],
      );
      assert.deepEqual(read, ["message:after the build"]);
    }),
  );

  it.effect("keeps a steer its turn never took from a later turn: the chat has queued it", () =>
    Effect.gen(function* () {
      const { steer, drain, settled, read } = yield* setup();
      yield* steer("late");
      yield* Deferred.succeed(settled, undefined);
      assert.deepEqual((yield* drain()).items, []);
      assert.deepEqual(read, []);
    }),
  );

  it.effect("withdraws a steer interrupted while the agent is handling the nudge", () =>
    Effect.gen(function* () {
      const nudged = yield* Deferred.make<void>();
      const { steer, drain } = yield* setup(
        Deferred.succeed(nudged, undefined).pipe(Effect.andThen(Effect.never)),
      );
      const fiber = yield* steer("cancelled message").pipe(Effect.forkChild);
      yield* Deferred.await(nudged);
      yield* Fiber.interrupt(fiber);
      assert.deepEqual((yield* drain()).items, []);
    }),
  );
});
