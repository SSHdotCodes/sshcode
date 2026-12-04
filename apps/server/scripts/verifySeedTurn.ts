import {
  isTerminalRunStatus,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadStreamItem,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { QaSandboxHostError } from "../src/preview/QaSandboxHost.ts";

export const verifySeedTurn = <E, R>(
  events: Stream.Stream<OrchestrationV2ThreadStreamItem, E, R>,
  readProjection: Effect.Effect<OrchestrationV2ThreadProjection, E, R>,
) =>
  Effect.gen(function* () {
    // A burst of thread events can fill the socket's receive buffer. Consume the run
    // update before requesting the transcript on that same socket.
    yield* events.pipe(
      Stream.filter((item) =>
        item.kind === "snapshot"
          ? item.projection.runs.some((run) => isTerminalRunStatus(run.status))
          : item.kind === "event" &&
            item.event.type === "run.updated" &&
            isTerminalRunStatus(item.event.payload.status),
      ),
      Stream.take(1),
      Stream.runDrain,
    );
    const projection = yield* readProjection;
    if (!projection.runs.some((run) => run.status === "completed")) {
      return yield* new QaSandboxHostError({ stage: "seed", cause: "Fixture turn failed." });
    }
    if (
      !projection.messages.some((message) => message.role === "assistant") ||
      projection.turnItems.length === 0
    ) {
      return yield* new QaSandboxHostError({
        stage: "seed",
        cause: "Fixture transcript is incomplete.",
      });
    }
  });
