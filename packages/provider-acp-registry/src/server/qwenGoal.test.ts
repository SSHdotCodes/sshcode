import { expect, it } from "@effect/vitest";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { holdPromptForQwenGoal, QWEN_END_TURN, QWEN_START_TURN } from "./qwenGoal.ts";

it.effect("a timed-out Stop releases later prompts even before Qwen sends its late end", () =>
  Effect.gen(function* () {
    const runtime = holdPromptForQwenGoal(yield* AcpSessionRuntime.AcpSessionRuntime);
    const turn = (method: string) =>
      runtime.handleExtNotification(
        method,
        Schema.Struct({ sessionId: Schema.String }),
        () => Effect.void,
      );
    const prompt = (text: string) =>
      runtime
        .prompt({ prompt: [{ type: "text", text }] })
        .pipe(Effect.forkChild({ startImmediately: true }));

    yield* runtime.handleSessionUpdate(() => Effect.void);
    yield* turn(QWEN_START_TURN);
    const held = yield* prompt("/goal Fix it");
    expect(held.pollUnsafe()).toBeUndefined();
    const stop = yield* runtime.cancel.pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("10 seconds");
    yield* Fiber.join(stop);
    expect(yield* Fiber.join(held)).toEqual({ stopReason: "cancelled" });
    expect((yield* prompt("Next")).pollUnsafe()).toEqual(Exit.succeed({ stopReason: "end_turn" }));
    yield* turn(QWEN_END_TURN);
    expect((yield* prompt("Again")).pollUnsafe()).toEqual(Exit.succeed({ stopReason: "end_turn" }));
  }).pipe(
    Effect.provide(
      Layer.mock(AcpSessionRuntime.AcpSessionRuntime)({
        processContainment: "none",
        prompt: () => Effect.succeed({ stopReason: "end_turn" }),
        cancel: Effect.void,
        // Deliver each notification as its handler is registered.
        handleExtNotification: (_, payload, handler) =>
          handler(Schema.decodeUnknownSync(payload)({ sessionId: "s" })).pipe(Effect.orDie),
        handleSessionUpdate: (handler) =>
          handler({
            sessionId: "s",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "" },
              _meta: {
                goalState: { activity: "running", goal: { objective: "Fix it", status: "active" } },
              },
            },
          }).pipe(Effect.orDie),
      }),
    ),
  ),
);
