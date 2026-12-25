import type { MessageId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import type { AcpAdapterV2ExtensionContext, AcpAdapterV2Flavor } from "./adapter.ts";

/**
 * A pull-based steering extension (Qwen Code): during a turn the agent asks the client for queued
 * user input with `craft/drainMidTurnQueue` after every tool step, and, once nudged with
 * `craft/midTurnSendNow`, while a reply streams (it then stops that reply and answers the input).
 * Agents announce nothing at initialize, so a flavor opts in per agent, with `steerReportsRead`.
 */
export const MID_TURN_DRAIN_METHOD = "craft/drainMidTurnQueue";
export const MID_TURN_SEND_NOW_METHOD = "craft/midTurnSendNow";

const DrainRequest = Schema.Struct({ sessionId: Schema.String });

type SteerInput = Parameters<NonNullable<AcpAdapterV2Flavor["steer"]>>[0];

interface QueuedSteer {
  readonly text: string;
  readonly messageId: MessageId;
  readonly turnOver: SteerInput["turnOver"];
}

export const makeAcpMidTurnQueue = Effect.gen(function* () {
  const queued = yield* Ref.make(new Map<string, ReadonlyArray<QueuedSteer>>());
  const withdraw = (sessionId: string, steer: QueuedSteer) =>
    Ref.update(queued, (current) => {
      const remaining = (current.get(sessionId) ?? []).filter((item) => item !== steer);
      const next = new Map(current);
      if (remaining.length === 0) next.delete(sessionId);
      else next.set(sessionId, remaining);
      return next;
    });

  /**
   * Hands every live steer for the session to the agent. One whose turn has ended is dropped: the
   * chat has queued it again.
   */
  const drain = (sessionId: string, steerRead: AcpAdapterV2ExtensionContext["steerRead"]) =>
    Effect.gen(function* () {
      const items = yield* Ref.modify(queued, (current) => {
        const next = new Map(current);
        next.delete(sessionId);
        return [current.get(sessionId) ?? [], next] as const;
      });
      const live = yield* Effect.filter(items, (item) =>
        Effect.map(item.turnOver.isDone, (done) => !done),
      );
      yield* Effect.forEach(live, ({ messageId }) => steerRead({ sessionId, messageId }), {
        discard: true,
      });
      return {
        items: live.map((item) => ({
          content: [{ type: "text", text: item.text }],
          displayText: item.text,
        })),
        hasQueuedPrompt: false,
      };
    }).pipe(Effect.uninterruptible);

  const registerExtensions = (context: AcpAdapterV2ExtensionContext) =>
    context.runtime.handleExtRequest(MID_TURN_DRAIN_METHOD, DrainRequest, ({ sessionId }) =>
      drain(sessionId, context.steerRead),
    );

  /**
   * Queues the text for the agent's next drain and, while it writes, nudges it to drain now. During
   * a tool a nudge does harm (Qwen Code 0.31): it moves a command to the background and cancels any
   * other tool, a subagent included, and the turn with it. The tool's end drains by itself.
   */
  const steer = (input: SteerInput) => {
    const item: QueuedSteer = {
      text: input.text,
      messageId: input.messageId,
      turnOver: input.turnOver,
    };
    return Ref.update(queued, (current) =>
      new Map(current).set(input.sessionId, [...(current.get(input.sessionId) ?? []), item]),
    ).pipe(
      Effect.andThen(
        input.toolRunning
          ? Effect.void
          : input.runtime
              .request(MID_TURN_SEND_NOW_METHOD, { sessionId: input.sessionId })
              .pipe(Effect.timeoutOption("2 seconds"), Effect.ignore),
      ),
      Effect.onInterrupt(() => withdraw(input.sessionId, item)),
    );
  };

  return { registerExtensions, steer } as const;
});
