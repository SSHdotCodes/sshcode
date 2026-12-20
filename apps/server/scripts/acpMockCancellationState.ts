import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

export function beginAcpMockPrompt(cancelledSessions: Set<string>, sessionId: string): void {
  cancelledSessions.delete(sessionId);
}

// Progress and queue fixtures spend most of the turn waiting. Let a Stop wake
// the current delay, including a Stop that arrived during the preceding tool.
export function makeQaDelays(cancelledSessions: ReadonlySet<string>) {
  const pending = new Map<string, Deferred.Deferred<void>>();
  return {
    cancel: Effect.fnUntraced(function* (sessionId: string) {
      const signal = pending.get(sessionId);
      if (signal) yield* Deferred.succeed(signal, undefined);
    }),
    cancelledDuring: Effect.fnUntraced(function* (sessionId: string, delay: Duration.Input) {
      const signal = yield* Deferred.make<void>();
      if (cancelledSessions.has(sessionId)) return true;
      pending.set(sessionId, signal);
      try {
        return Option.isSome(yield* Deferred.await(signal).pipe(Effect.timeoutOption(delay)));
      } finally {
        if (pending.get(sessionId) === signal) pending.delete(sessionId);
      }
    }),
  };
}
