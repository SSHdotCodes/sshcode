import type { TerminalAttachStreamEvent, TerminalSessionSnapshot } from "@t3tools/contracts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

/** What a client may be behind by: more lines than its scrollback keeps. */
const MAX_BACKLOG = 2 * 1024 * 1024;
const CATCH_UP = Symbol("terminal/catchUp");
type Waiting = Arr.NonEmptyReadonlyArray<TerminalAttachStreamEvent | typeof CATCH_UP>;
/** A catch-up waits alone: nothing joins it before the client is there. */
const isOutput = (
  waiting: Waiting,
): waiting is Arr.NonEmptyReadonlyArray<TerminalAttachStreamEvent> => waiting[0] !== CATCH_UP;

/**
 * One client's live view of a terminal. A phone or a slow window that falls far behind a flood of
 * output gets the terminal as it is by then instead of all it missed. That bounds what the server
 * keeps for it, and shows it Ctrl+C right away.
 */
export const terminalFeed = <E, R>(input: {
  readonly threadId: string;
  readonly terminalId: string;
  readonly attach: (
    listener: (event: TerminalAttachStreamEvent) => Effect.Effect<void>,
  ) => Effect.Effect<() => void, E, R>;
  /** Hands `read` the terminal now, or null once it is closed, in one step with later events. */
  readonly current: <A>(read: (terminal: TerminalSessionSnapshot | null) => A) => Effect.Effect<A>;
  readonly maxBacklog?: number;
}): Stream.Stream<TerminalAttachStreamEvent, E, Exclude<R, Scope.Scope>> =>
  Stream.suspend(() => {
    const maxBacklog = input.maxBacklog ?? MAX_BACKLOG;
    let backlog = 0;
    let behind = false;
    /** The last event the snapshot of a catch-up already holds. */
    let shown = -1;
    let lastError: TerminalAttachStreamEvent | null = null;

    const catchUp = input.current((snapshot): Arr.NonEmptyArray<TerminalAttachStreamEvent> => {
      behind = false;
      backlog = 0;
      if (snapshot === null) {
        shown = -1;
        return [{ type: "closed", threadId: input.threadId, terminalId: input.terminalId }];
      }
      shown = snapshot.sequence ?? -1;
      return snapshot.status === "error" && lastError !== null
        ? [{ type: "snapshot", snapshot }, lastError]
        : [{ type: "snapshot", snapshot }];
    });

    return Stream.callback<TerminalAttachStreamEvent | typeof CATCH_UP, E, R>((queue) => {
      const listener = (event: TerminalAttachStreamEvent) =>
        Effect.suspend(() => {
          if (event.type === "error") lastError = event;
          if (behind) return Effect.void;
          if (event.type === "closed") shown = -1;
          // A terminal that starts can be a new one, which counts from zero again.
          else if ("snapshot" in event) shown = event.snapshot.sequence ?? -1;
          else if (
            event.type !== "error" &&
            event.sequence !== undefined &&
            event.sequence <= shown
          )
            return Effect.void;
          if (Queue.sizeUnsafe(queue) === 0) backlog = 0;
          if (event.type === "output") backlog += event.data.length;
          if (backlog <= maxBacklog) return Effect.asVoid(Queue.offer(queue, event));
          behind = true;
          return Queue.clear(queue).pipe(
            Effect.andThen(Queue.offer(queue, CATCH_UP)),
            Effect.ignore,
          );
        });
      return Effect.acquireRelease(input.attach(listener), (unsubscribe) =>
        Effect.sync(unsubscribe),
      ).pipe(Effect.catchCause((cause) => Queue.failCause(queue, cause)));
    }).pipe(
      Stream.mapArrayEffect((waiting) => (isOutput(waiting) ? Effect.succeed(waiting) : catchUp)),
    );
  });
