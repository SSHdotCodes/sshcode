import { expect, it } from "@effect/vitest";
import {
  ThreadId,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadStreamItem,
} from "@t3tools/contracts";
import { idleThreadProjection, liveThreadShell } from "../src/mcp/McpToolAccess.testkit.ts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { verifySeedTurn } from "./verifySeedTurn.ts";

it.effect(
  "consumes the fixture's event burst before requesting the transcript on the same socket",
  () =>
    Effect.gen(function* () {
      const reads: number[] = [];
      let received = 0;
      const run = { status: "failed" } as OrchestrationV2Run;
      const terminal = {
        kind: "event",
        event: { type: "run.updated", payload: run },
        sequence: 33,
      } as OrchestrationV2ThreadStreamItem;
      const events = Stream.fromIterable([
        ...Array.from({ length: 32 }, (_, sequence) => ({
          kind: "unknown-event" as const,
          sequence,
          eventType: "other",
        })),
        terminal,
      ]).pipe(
        Stream.tap(() =>
          Effect.sync(() => {
            received++;
          }),
        ),
      );
      const projection = {
        ...idleThreadProjection(liveThreadShell(ThreadId.make("qa-seed"))),
        runs: [run],
      };
      const error = yield* verifySeedTurn(
        events,
        Effect.sync(() => {
          reads.push(received);
          return projection;
        }),
      ).pipe(Effect.flip);
      expect(reads).toEqual([33]);
      expect(error.cause).toBe("Fixture turn failed.");
    }),
);
