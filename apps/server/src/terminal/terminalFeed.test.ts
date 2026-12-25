import { describe, expect, it } from "@effect/vitest";
import type { TerminalAttachStreamEvent, TerminalSessionSnapshot } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { terminalFeed } from "./terminalFeed.ts";

const ids = { threadId: "thread-1", terminalId: "term-1" };
type Listener = (event: TerminalAttachStreamEvent) => Effect.Effect<void>;

/** A terminal whose client reads one message at a time and otherwise stands still. */
const makeTerminal = Effect.gen(function* () {
  let listener: Listener = () => Effect.void;
  let session: TerminalSessionSnapshot | null = null;
  const start = (sequence = 0) => {
    session = {
      ...ids,
      cwd: "/tmp",
      worktreePath: null,
      status: "running",
      pid: 1,
      history: "",
      exitCode: null,
      exitSignal: null,
      label: "bash",
      updatedAt: "2026-12-24T00:00:00.000Z",
      sequence,
    };
    return session;
  };
  const advance = (change: Partial<TerminalSessionSnapshot>) => {
    session = { ...session!, ...change, sequence: session!.sequence! + 1 };
    return session.sequence!;
  };
  const messages = yield* Queue.unbounded<ReadonlyArray<TerminalAttachStreamEvent>>();
  const next = yield* Queue.unbounded<void>();
  yield* terminalFeed({
    ...ids,
    attach: (attached) =>
      Effect.suspend(() => {
        listener = attached;
        return attached({ type: "snapshot", snapshot: start() }).pipe(Effect.as(() => {}));
      }),
    current: (read) => Effect.sync(() => read(session)),
    maxBacklog: 10,
  }).pipe(
    Stream.runForEachArray((batch) =>
      Queue.offer(messages, batch).pipe(Effect.andThen(Queue.take(next))),
    ),
    Effect.forkScoped,
  );
  const read = Queue.take(messages);
  expect((yield* read).map((event) => event.type)).toEqual(["snapshot"]);
  const show = (event: TerminalAttachStreamEvent) =>
    event.type === "output"
      ? event.data
      : event.type === "snapshot"
        ? `[${event.snapshot.status}] ${event.snapshot.history}`
        : event.type;
  return {
    advance,
    start,
    send: (event: TerminalAttachStreamEvent) => Effect.suspend(() => listener(event)),
    output: (data: string) =>
      Effect.suspend(() =>
        listener({
          type: "output",
          ...ids,
          data,
          sequence: advance({ history: `${session!.history}${data}`.slice(-6) }),
        }),
      ),
    close: Effect.suspend(() => {
      session = null;
      return listener({ type: "closed", ...ids, sequence: 99 });
    }),
    /** What the client is sent once it is done with the previous message. */
    receive: Queue.offer(next, undefined).pipe(
      Effect.andThen(read),
      Effect.map((batch) => batch.map(show)),
    ),
  };
});

describe("terminalFeed", () => {
  it.effect("sends all output to a client that keeps up", () =>
    Effect.gen(function* () {
      const terminal = yield* makeTerminal;
      for (const data of ["12345", "67890"]) yield* terminal.output(data);
      expect(yield* terminal.receive).toEqual(["12345", "67890"]);
      // What it has taken no longer counts.
      yield* terminal.output("abcdefghij");
      expect(yield* terminal.receive).toEqual(["abcdefghij"]);
    }),
  );

  it.effect("shows a client that fell behind the terminal as it is by then", () =>
    Effect.gen(function* () {
      const terminal = yield* makeTerminal;
      for (let line = 0; line < 1_000; line += 1) yield* terminal.output("flood ");
      yield* terminal.output("^C");
      yield* terminal.output("$ ");
      expect(yield* terminal.receive).toEqual(["[running] d ^C$ "]);
      yield* terminal.output("next");
      expect(yield* terminal.receive).toEqual(["next"]);
    }),
  );

  it.effect("does not repeat output that the terminal it caught up to already held", () =>
    Effect.gen(function* () {
      const terminal = yield* makeTerminal;
      yield* terminal.output("0123456789+");
      // The terminal holds this output before it is announced.
      const sequence = terminal.advance({ history: "early" });
      expect(yield* terminal.receive).toEqual(["[running] early"]);
      yield* terminal.send({ type: "output", ...ids, data: "early", sequence });
      yield* terminal.output("late");
      expect(yield* terminal.receive).toEqual(["late"]);
    }),
  );

  it.effect("tells a client that fell behind why its terminal stopped", () =>
    Effect.gen(function* () {
      const terminal = yield* makeTerminal;
      yield* terminal.output("0123456789+");
      terminal.advance({ status: "error" });
      yield* terminal.send({ type: "error", ...ids, message: "No shell" });
      expect(yield* terminal.receive).toEqual(["[error] 56789+", "error"]);
    }),
  );

  it.effect("follows a terminal that closed and opened again while the client was behind", () =>
    Effect.gen(function* () {
      const terminal = yield* makeTerminal;
      yield* terminal.output("0123456789+");
      yield* terminal.close;
      expect(yield* terminal.receive).toEqual(["closed"]);
      yield* terminal.send({ type: "snapshot", snapshot: terminal.start(1) });
      yield* terminal.output("hi");
      expect(yield* terminal.receive).toEqual(["[running] ", "hi"]);
    }),
  );

  it.effect("shows a terminal that opened anew after its old session was forgotten", () =>
    Effect.gen(function* () {
      const terminal = yield* makeTerminal;
      for (let line = 0; line < 100; line += 1) yield* terminal.output("flood ");
      expect(yield* terminal.receive).toEqual(["[running] flood "]);
      // An old ended session goes without a word, and the next one counts from zero again.
      yield* terminal.send({ type: "snapshot", snapshot: terminal.start(1) });
      yield* terminal.output("hi");
      expect(yield* terminal.receive).toEqual(["[running] ", "hi"]);

      for (let line = 0; line < 100; line += 1) yield* terminal.output("flood ");
      expect(yield* terminal.receive).toEqual(["[running] flood "]);
      const snapshot = terminal.start(1);
      yield* terminal.send({ type: "restarted", ...ids, sequence: 1, snapshot });
      yield* terminal.output("again");
      expect(yield* terminal.receive).toEqual(["restarted", "again"]);
    }),
  );
});
