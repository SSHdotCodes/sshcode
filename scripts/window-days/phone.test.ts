import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { RpcClient } from "effect/rpc";
import { Socket } from "effect/socket";
import * as TestClock from "effect/testing/TestClock";
import {
  type DraftFrame,
  ThreadId,
  WS_METHODS,
  WsRpcGroup,
} from "../../packages/contracts/src/index.ts";
import { phoneProtocol } from "./phone.ts";

it.effect("receives drafts after a late ping on an idle connection (11285 and 11317)", () =>
  Effect.gen(function* () {
    const clock = yield* Clock.Clock;
    // A timer can wake a millisecond late even on a healthy connection.
    const lateClock = {
      ...clock,
      sleep: (delay: Duration.Duration) => clock.sleep(Duration.sum(delay, Duration.millis(1))),
    };
    const frames = yield* Queue.unbounded<string>();
    const requests = yield* Queue.unbounded<string>();
    const write = (frame: string | Uint8Array | Socket.CloseEvent) => {
      if (frame instanceof Socket.CloseEvent) return Effect.void;
      const message: { _tag: string; id: string } = JSON.parse(
        typeof frame === "string" ? frame : new TextDecoder().decode(frame),
      );
      if (message._tag === "Ping")
        return Queue.offer(frames, '{"_tag":"Pong"}').pipe(Effect.asVoid);
      if (message._tag === "Request") return Queue.offer(requests, message.id).pipe(Effect.asVoid);
      return Effect.void;
    };
    const socket = Socket.make({
      reader: Effect.succeed({
        upgrade: () => Effect.void,
        pull: Queue.take(frames).pipe(
          Effect.map((frame) => [new TextEncoder().encode(frame)] as const),
        ),
      }),
      writer: Effect.succeed({
        write,
        writeAll: (chunks) => Effect.forEach(chunks, write, { discard: true }),
      }),
    });
    const layer = yield* Layer.build(
      phoneProtocol.pipe(Layer.provide(Layer.succeed(Socket.Socket, socket))),
    ).pipe(Effect.provideService(Clock.Clock, lateClock));
    const client = yield* RpcClient.make(WsRpcGroup).pipe(Effect.provide(layer));
    const received = yield* client[WS_METHODS.draftsSubscribe]({}).pipe(
      Stream.runHead,
      Effect.forkScoped,
    );
    const requestId = yield* Queue.take(requests);
    yield* TestClock.adjust("12 seconds");
    const update = {
      type: "change",
      draft: { target: ThreadId.make("chat-3"), text: "Next draft" },
    } satisfies DraftFrame;
    yield* Queue.offer(frames, JSON.stringify({ _tag: "Chunk", requestId, values: [update] }));
    const result = yield* Fiber.join(received);
    assert.deepEqual(Option.getOrUndefined(result), update);
  }),
);
