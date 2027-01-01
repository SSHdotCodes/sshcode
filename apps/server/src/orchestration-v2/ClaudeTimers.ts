/**
 * Keeps what Claude said it would do later (`CronCreate`, `ScheduleWakeup`, `/loop`).
 *
 * Claude Code holds these timers in its process. A restart or an app update ends that process,
 * and nothing starts it again before the next message, so the chat never woke up. The timers are
 * saved here as Claude reports them at the end of a turn. While a process has one, that process
 * sends it. Otherwise ClaudeTimerWorker sends its prompt when it is due, or at the next start when
 * the server was off then.
 *
 * @module ClaudeTimers
 */
import { ThreadId } from "@t3tools/contracts";
import type {
  ProviderSessionTimer,
  ProviderSessionTimers,
} from "@t3tools/provider-core/server/ProviderAdapter";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import { loadStateFile } from "../persistence/stateFile.ts";
import { nextCronRun } from "../scheduling/nextCronRun.ts";

const FILE = "claude-timers.json";
// CronCreate runs a recurring job once more at or after its seven-day lifetime.
const LIFETIME_MS = 7 * 24 * 60 * 60_000;

const Timer = Schema.Struct({
  id: Schema.NonEmptyString,
  /** When it goes off, in epoch milliseconds. */
  at: Schema.Finite,
  prompt: Schema.NonEmptyString,
  /** The cron fields of a job that repeats. */
  repeats: Schema.optionalKey(Schema.String),
  expiresAt: Schema.optionalKey(Schema.Finite),
  /** Set by `ScheduleWakeup`: a resumed Claude brings its other timers back, but not this one. */
  wakeup: Schema.optionalKey(Schema.Literal(true)),
}) satisfies Schema.Codec<ProviderSessionTimer, unknown>;
type SavedTimer = typeof Timer.Type;
const Stored = Schema.Struct({
  version: Schema.Literal(1),
  chats: Schema.Record(ThreadId, Schema.Array(Timer)),
});
const decodeFile = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.Literal(1),
      chats: Schema.Record(Schema.String, Schema.Unknown),
    }),
  ),
);
const isTimer = Schema.is(Timer);
const isThreadId = Schema.is(ThreadId);
// Only a broken envelope makes the whole file unreadable. Never log the prompts in a parse error.
const decodeStored = (contents: string) =>
  decodeFile(contents).pipe(
    Effect.mapError(() => "Invalid Claude timers file"),
    Effect.map(({ version, chats }) => ({
      version,
      chats: Object.fromEntries(
        Object.entries(chats).flatMap(([id, entries]) => {
          if (!isThreadId(id) || !Array.isArray(entries)) return [];
          const timers = entries.filter(isTimer);
          return timers.length ? [[id, timers] as const] : [];
        }),
      ),
    })),
  );
const encodeStored = Schema.encodeEffect(Schema.fromJsonString(Stored));

export interface DueTimer {
  readonly threadId: ThreadId;
  readonly timer: SavedTimer;
}

export type ClaudeTimerProcess = ReturnType<ProviderSessionTimers["open"]> & {
  readonly saved?: Effect.Effect<void>;
  readonly beginRestore?: () => (readyMs: number) => void;
  readonly deleted?: (id: string) => void;
  readonly fired?: (prompt: string, at: number) => void;
  /** A prompt reached a process whose timers were forgotten: settling a chat leaves it running. */
  readonly used?: () => void;
};

/** The timers in memory. `changed` is called after each change that has to be saved. */
export function makeTimers(
  saved: Readonly<Record<ThreadId, ReadonlyArray<SavedTimer>>>,
  changed: () => void,
  clock?: Pick<Clock.Clock, "currentTimeMillisUnsafe">,
  flushed: Effect.Effect<void> = Effect.void,
) {
  const chats = new Map(
    Object.entries(saved).map(([id, timers]) => [ThreadId.make(id), timers] as const),
  );
  /** The process each chat has now, with the ids of the timers it sends itself. */
  const processes = new Map<ThreadId, { held: ReadonlySet<string>; restoring: boolean }>();

  const set = (threadId: ThreadId, timers: ReadonlyArray<SavedTimer>) => {
    const before = chats.get(threadId) ?? [];
    if (JSON.stringify(before) === JSON.stringify(timers)) return;
    if (timers.length === 0) chats.delete(threadId);
    else chats.set(threadId, timers);
    changed();
  };
  // A running CLI gives an expiring job one last turn. On restore it omits expired jobs.
  if (clock) {
    const now = clock.currentTimeMillisUnsafe();
    for (const [threadId, timers] of chats) {
      const active = timers.filter(
        (timer) => timer.repeats === undefined || (timer.expiresAt ?? timer.at + LIFETIME_MS) > now,
      );
      if (active.length !== timers.length) set(threadId, active);
    }
  }
  /** The chat's timers that no process sends. */
  const left = (threadId: ThreadId) => {
    const process = processes.get(threadId);
    if (process?.restoring) return [];
    return (chats.get(threadId) ?? []).filter((timer) => !process?.held.has(timer.id));
  };

  /** Its prompt is in the chat: one that repeats waits for its next time, skipping missed ones. */
  const sent = ({ threadId, timer }: DueTimer, nowMs: number) => {
    const after = Math.max(timer.at, nowMs);
    // Older files only recorded the next firing. Use it as an upper bound on creation.
    const expiresAt = timer.expiresAt ?? timer.at + LIFETIME_MS;
    const next =
      timer.repeats === undefined || after >= expiresAt ? null : nextCronRun(timer.repeats, after);
    set(
      threadId,
      (chats.get(threadId) ?? []).flatMap((other) =>
        other !== timer ? [other] : next === null ? [] : [{ ...other, at: next, expiresAt }],
      ),
    );
  };

  const session: ProviderSessionTimers = {
    open: ({ threadId, resumes, nowMs }): ClaudeTimerProcess => {
      // Older CLIs without a startup snapshot only bring back unexpired crons.
      const expected = (at: number) =>
        new Set(
          !resumes
            ? []
            : (chats.get(threadId) ?? [])
                .filter(
                  (timer) =>
                    timer.wakeup !== true && (timer.repeats !== undefined || timer.at > at),
                )
                .map((timer) => timer.id),
        );
      const process = { held: expected(nowMs), restoring: false };
      processes.set(threadId, process);
      const live = () => processes.get(threadId) === process;
      let ended = false;
      return {
        saved: flushed,
        beginRestore: () => {
          process.restoring = true;
          return (readyMs) => {
            // A one-shot can pass while the CLI starts. If absent from its list, we own it.
            process.held = expected(readyMs);
            process.restoring = false;
          };
        },
        report: (timers) => {
          if (!live()) return;
          process.restoring = false;
          const ids = new Set(timers.map((timer) => timer.id));
          // One wake-up at a time: a new one takes the place of the one from before the restart.
          const rest = left(threadId).filter(
            (timer) =>
              !ids.has(timer.id) && !(timer.wakeup && timers.some((other) => other.wakeup)),
          );
          process.held = ids;
          // Only the process that made a timer knows its whole prompt; a resumed one reports it cut.
          const known = new Map((chats.get(threadId) ?? []).map((timer) => [timer.id, timer]));
          const now = clock?.currentTimeMillisUnsafe() ?? nowMs;
          set(threadId, [
            ...timers.map((timer) => {
              const previous = known.get(timer.id);
              return {
                ...timer,
                prompt: previous?.prompt ?? timer.prompt,
                ...(timer.repeats === undefined
                  ? {}
                  : {
                      expiresAt:
                        previous?.expiresAt ?? Math.min(previous?.at ?? now, now) + LIFETIME_MS,
                    }),
              };
            }),
            ...rest,
          ]);
        },
        deleted: (id) => {
          if (live())
            set(
              threadId,
              (chats.get(threadId) ?? []).filter((timer) => timer.id !== id),
            );
        },
        fired: (prompt, at) => {
          if (!live()) return;
          // The submit hook names the prompt, not a job id. Two jobs may share it.
          const timer = chats
            .get(threadId)
            ?.filter(
              (job) =>
                process.held.has(job.id) && !job.wakeup && job.prompt === prompt && job.at <= at,
            )
            .toSorted((a, b) => a.at - b.at)[0];
          if (timer) sent({ threadId, timer }, at);
        },
        stopWakeup: () => {
          if (!live()) return;
          set(
            threadId,
            (chats.get(threadId) ?? []).filter((timer) => timer.wakeup !== true),
          );
        },
        used: () => {
          if (ended || processes.has(threadId)) return;
          process.held = new Set();
          processes.set(threadId, process);
        },
        closed: () => {
          ended = true;
          if (live()) processes.delete(threadId);
        },
      };
    },
    forget: (threadId) => {
      // The old process can still send a last Stop snapshot while closing. Its next prompt counts
      // it again.
      processes.delete(threadId);
      set(threadId, []);
    },
  };

  return {
    session,
    all: () => Object.fromEntries(chats) as Record<ThreadId, ReadonlyArray<SavedTimer>>,
    stillDue: ({ threadId, timer }: DueTimer, nowMs: number) =>
      timer.at <= nowMs && left(threadId).includes(timer),
    due: (nowMs: number): ReadonlyArray<DueTimer> =>
      [...chats.keys()].flatMap((threadId) =>
        left(threadId)
          .filter((timer) => timer.at <= nowMs)
          .map((timer) => ({ threadId, timer })),
      ),
    sent,
  };
}

export class ClaudeTimers extends Context.Service<ClaudeTimers, ReturnType<typeof makeTimers>>()(
  "t3/orchestration-v2/ClaudeTimers",
) {}

export const layer = Layer.effect(
  ClaudeTimers,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const filePath = path.join(stateDir, FILE);
    const saved = yield* loadStateFile({
      filePath,
      decode: decodeStored,
      empty: { version: 1 as const, chats: {} },
    }).pipe(
      // A file nobody may read must not keep the server from starting.
      Effect.catch((cause) =>
        Effect.logWarning("Could not read Claude's saved timers", { cause }).pipe(
          Effect.as({ version: 1 as const, chats: {} }),
        ),
      ),
    );
    const changes = yield* Queue.sliding<void>(1);
    const flushed = yield* Latch.make(true);
    let revision = 0;
    const timers = makeTimers(
      saved.chats,
      () => {
        revision++;
        flushed.closeUnsafe();
        Queue.offerUnsafe(changes, undefined);
      },
      yield* Clock.Clock,
      // A full disk must not hang the turn. The writer keeps trying in the background.
      flushed.await.pipe(Effect.timeoutOption("2 seconds"), Effect.asVoid),
    );
    const save = Effect.scoped(
      Effect.gen(function* () {
        yield* fs.makeDirectory(stateDir, { recursive: true });
        const directory = yield* fs.makeTempDirectoryScoped({
          directory: stateDir,
          prefix: ".claude-timers-",
        });
        const temporary = path.join(directory, FILE);
        const writing = revision;
        const contents = yield* encodeStored({ version: 1, chats: timers.all() });
        yield* fs.writeFileString(temporary, contents, { mode: 0o600 });
        yield* fs.rename(temporary, filePath);
        if (writing === revision) flushed.openUnsafe();
      }),
    );
    yield* Effect.addFinalizer(() => (flushed.isOpen() ? Effect.void : save.pipe(Effect.ignore)));
    yield* Queue.take(changes).pipe(
      Effect.andThen(
        Effect.uninterruptible(save).pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("Could not save Claude's timers", { cause }),
          ),
          // A full disk: what is saved later is the newest state.
          Effect.retry(Schedule.spaced("5 seconds")),
        ),
      ),
      Effect.forever,
      Effect.forkScoped,
    );
    return ClaudeTimers.of(timers);
  }),
);
