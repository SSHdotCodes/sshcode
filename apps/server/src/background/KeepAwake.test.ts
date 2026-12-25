import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as KeepAwake from "./KeepAwake.ts";

describe("KeepAwake.serverKeepsHostAwake", () => {
  it("leaves desktop hosts to the app and skips platforms without an inhibitor", () => {
    expect(KeepAwake.serverKeepsHostAwake("web", "linux")).toBe(true);
    expect(KeepAwake.serverKeepsHostAwake("web", "darwin")).toBe(true);
    expect(KeepAwake.serverKeepsHostAwake("desktop", "darwin")).toBe(false);
    expect(KeepAwake.serverKeepsHostAwake("web", "freebsd")).toBe(false);
  });
});

describe("KeepAwake.holdWhileWanted", () => {
  it.effect("keeps one hold across a gap shorter than the grace and releases after it", () =>
    Effect.gen(function* () {
      const wanted = yield* Queue.unbounded<boolean>();
      const transitions = yield* Queue.unbounded<"held" | "released">();
      const hold = Effect.acquireRelease(Queue.offer(transitions, "held"), () =>
        Queue.offer(transitions, "released"),
      ).pipe(Effect.andThen(Effect.never), Effect.scoped);
      yield* KeepAwake.holdWhileWanted(Stream.fromQueue(wanted), hold, "60 seconds").pipe(
        Effect.forkScoped,
      );

      yield* Queue.offer(wanted, true);
      expect(yield* Queue.take(transitions)).toBe("held");

      yield* Queue.offer(wanted, false);
      yield* TestClock.adjust("30 seconds");
      yield* Queue.offer(wanted, true);
      yield* TestClock.adjust("120 seconds");
      expect(yield* Queue.size(transitions)).toBe(0);

      yield* Queue.offer(wanted, false);
      yield* TestClock.adjust("120 seconds");
      expect(yield* Queue.take(transitions)).toBe("released");
      expect(yield* Queue.size(transitions)).toBe(0);
    }),
  );
});

describe("KeepAwake.holdInhibitor", () => {
  /** Holds with a `systemd-inhibit` that exits at once, and counts how often it was started. */
  const startsIn = (stderr: string) =>
    Effect.gen(function* () {
      const starts = yield* Ref.make(0);
      const spawner = ChildProcessSpawner.make(() =>
        Ref.update(starts, (count) => count + 1).pipe(
          Effect.as(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.empty,
              stderr: Stream.encodeText(Stream.make(stderr)),
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          ),
        ),
      );
      const command = KeepAwake.inhibitorCommand("linux", 1)!;
      yield* KeepAwake.holdInhibitor(spawner, command, yield* Ref.make(false)).pipe(
        Effect.forkScoped,
      );
      yield* TestClock.adjust("1 hour");
      return yield* Ref.get(starts);
    });

  it.effect("stops asking once polkit refuses, so no password prompt comes back", () =>
    Effect.gen(function* () {
      expect(
        yield* startsIn(
          "Failed to inhibit: Access denied as the requested operation requires interactive authentication.\n",
        ),
      ).toBe(1);
    }),
  );

  it.effect("starts the inhibitor again after any other exit", () =>
    Effect.gen(function* () {
      expect(yield* startsIn("Failed to inhibit: Connection reset by peer\n")).toBeGreaterThan(1);
    }),
  );
});
