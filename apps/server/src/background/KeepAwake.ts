import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ServerConfig from "../config.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import { forkParked } from "../serverActivation.ts";
import * as Settings from "../serverSettings.ts";

// Bridges gaps between back-to-back runs, so a long-idle machine does not sleep mid-queue.
const RELEASE_GRACE = Duration.seconds(60);

/** Each command holds its inhibitor until it exits, and exits on its own if the server dies. */
export function inhibitorCommand(
  platform: NodeJS.Platform,
  serverPid: number,
): { readonly command: string; readonly args: ReadonlyArray<string> } | undefined {
  switch (platform) {
    case "darwin":
      return { command: "caffeinate", args: ["-i", "-w", String(serverPid)] };
    case "linux":
      return {
        command: "sh",
        args: [
          "-c",
          // systemd 257+ lets polkit ask for a password unless told not to. Older versions never ask
          // and exit on the unknown option.
          'case "$(systemd-inhibit --help 2>/dev/null)" in *--no-ask-password*) set -- --no-ask-password "$@" ;; esac; exec systemd-inhibit "$@"',
          "sh",
          "--what=idle:sleep",
          "--who=SSHCode",
          "--why=Agents are working",
          "--mode=block",
          "tail",
          `--pid=${serverPid}`,
          "-f",
          "/dev/null",
        ],
      };
    case "win32":
      return {
        command: "powershell.exe",
        args: [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          // ES_CONTINUOUS | ES_SYSTEM_REQUIRED, held by this thread until Wait-Process returns.
          `$t = Add-Type -Name Power -Namespace T3 -PassThru -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint f);'; [void]$t::SetThreadExecutionState([uint32]2147483649); Wait-Process -Id ${serverPid}`,
        ],
      };
    default:
      return undefined;
  }
}

/** Whether this server holds its host awake: the desktop app keeps the computer awake itself. */
export function serverKeepsHostAwake(
  mode: ServerConfig.ServerConfig["Service"]["mode"],
  platform: NodeJS.Platform,
): boolean {
  return mode !== "desktop" && inhibitorCommand(platform, process.pid) !== undefined;
}

/**
 * Runs `hold` while `wanted` is true and for `grace` after it turns false; a true inside the
 * grace keeps the same hold. `hold` runs until interrupted.
 */
export const holdWhileWanted = <E, R>(
  wanted: Stream.Stream<boolean, E, R>,
  hold: Effect.Effect<void>,
  grace: Duration.Input = RELEASE_GRACE,
) =>
  wanted.pipe(
    Stream.changes,
    Stream.switchMap((on) =>
      on ? Stream.succeed(true) : Stream.fromEffect(Effect.as(Effect.sleep(grace), false)),
    ),
    Stream.changes,
    Stream.switchMap((on) => (on ? Stream.fromEffect(hold) : Stream.empty)),
    Stream.runDrain,
  );

// Reads, the event subscription and the inhibitor retry until they succeed; the cap keeps a
// host without an inhibitor (e.g. no logind) from retrying and warning constantly.
const backoff = Schedule.exponential("5 seconds").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.minutes(10))),
  ),
);
const retryWithBackoff =
  (message: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.tapCause((cause) => Effect.logWarning(message, { cause })),
      Effect.retry(backoff),
    );

class KeepAwakeInhibitorExited extends Schema.TaggedError<KeepAwakeInhibitorExited>()(
  "KeepAwakeInhibitorExited",
  { exitCode: Schema.Number, stderr: Schema.String },
) {}

// systemd-inhibit prints these when polkit refuses the lock; every other failure is worth a retry.
const POLKIT_DENIAL = /^Failed to inhibit: (?:Access denied|Interactive authentication required)/m;

/**
 * Holds one inhibitor until interrupted, restarting it if it exits. A refusal ends the hold: the
 * next stretch of work asks once more, because a login or a new polkit rule can allow it.
 */
export const holdInhibitor = (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  command: { readonly command: string; readonly args: ReadonlyArray<string> },
  refusalLogged: Ref.Ref<boolean>,
) =>
  Effect.gen(function* () {
    const child = yield* spawner.spawn(
      ChildProcess.make(command.command, command.args, {
        detached: false,
        shell: false,
        stdin: "ignore",
        stdout: "ignore",
        stderr: "pipe",
      }),
    );
    yield* Effect.logInfo("keep-awake holding sleep inhibitor", { pid: Number(child.pid) });
    yield* Effect.addFinalizer(() => Effect.logInfo("keep-awake released sleep inhibitor"));
    const stderr = yield* child.stderr.pipe(
      Stream.decodeText(),
      Stream.mkString,
      Effect.forkScoped,
    );
    const exitCode = Number(yield* child.exitCode);
    // The command the inhibitor ran can keep stderr open after it, so the wait is short.
    const reason = yield* Fiber.join(stderr).pipe(
      Effect.timeoutOption("1 second"),
      Effect.map((text) => Option.getOrElse(text, () => "").trim()),
    );
    if (POLKIT_DENIAL.test(reason)) {
      if (yield* Ref.getAndSet(refusalLogged, true)) return;
      return yield* Effect.logWarning(
        "keep-awake is on, but this computer does not let SSHCode block sleep without a password, so it can sleep while agents work. Add a polkit rule that allows org.freedesktop.login1.inhibit-block-sleep for this user, or turn off Keep awake while agents work.",
      );
    }
    return yield* new KeepAwakeInhibitorExited({ exitCode, stderr: reason });
  }).pipe(Effect.scoped, retryWithBackoff("keep-awake sleep inhibitor stopped"), Effect.ignore);

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const { mode } = yield* ServerConfig.ServerConfig;
    const platform = yield* HostProcess.Platform;
    if (!serverKeepsHostAwake(mode, platform)) return;
    const command = inhibitorCommand(platform, process.pid);
    if (command === undefined) return;
    const settings = yield* Settings.ServerSettingsService;
    const events = yield* OrchestrationEventStore.OrchestrationEventStore;
    const sql = yield* SqlClient.SqlClient;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    // The first status list repeats the partial recovery index's condition word for word:
    // SQLite uses that index only when the query states it.
    const hasActiveRun = sql<{ readonly active: number }>`
      SELECT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs
        WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
          AND status IN ('preparing', 'starting', 'running')
      ) AS active
    `.pipe(
      Effect.map((rows) => rows[0]?.active === 1),
      retryWithBackoff("keep-awake could not read active runs"),
    );
    // Read the cursor before the snapshot so a run changing in between is replayed, not missed.
    const active = Stream.unwrap(
      events.latestApplicationSequence.pipe(
        retryWithBackoff("keep-awake could not read the event cursor"),
        Effect.map((afterSequence) =>
          Stream.concat(
            Stream.succeed(undefined),
            events.streamProjectedApplicationEvents({
              afterSequence,
              filter: (stored) =>
                "event" in stored &&
                (stored.event.type === "run.created" || stored.event.type === "run.updated"),
              project: ({ sequence }) => ({ sequence }),
            }),
          ),
        ),
      ),
    ).pipe(
      Stream.mapEffect(() => hasActiveRun),
      // A failed subscription resubscribes, which re-reads the cursor and the snapshot.
      Stream.tapCause((cause) =>
        Effect.logWarning("keep-awake run event stream failed", { cause }),
      ),
      Stream.retry(backoff),
    );
    const enabled = Stream.unwrap(
      Effect.gen(function* () {
        const changes = yield* settings.subscribeChanges;
        const current = yield* settings.getSettings.pipe(
          Effect.map((value) => value.keepAwakeWhileAgentsWork),
          Effect.orElseSucceed(() => true),
        );
        return Stream.concat(
          Stream.succeed(current),
          Stream.map(changes, (value) => value.keepAwakeWhileAgentsWork),
        );
      }),
    );

    const hold = holdInhibitor(spawner, command, yield* Ref.make(false));

    yield* forkParked(
      holdWhileWanted(
        Stream.zipLatestWith(enabled, active, (on, busy) => on && busy),
        hold,
      ).pipe(Effect.catchCause((cause) => Effect.logWarning("keep-awake stopped", { cause }))),
    );
  }),
);
