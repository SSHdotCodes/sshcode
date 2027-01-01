import * as NodeOS from "node:os";
import * as ExecutionResources from "../execution/ExecutionResources.ts";
import {
  MonitorError,
  type MonitorInfo,
  type MonitorStartInput,
  type OrchestrationV2Notification,
  ThreadId,
} from "@t3tools/contracts";
import {
  mergeProviderInstanceEnvironment,
  restartJobsEnabled,
} from "@t3tools/provider-core/server/instanceEnvironment";
import {
  AgentScope,
  type AgentJob,
  type AgentScopeCommand,
  JobMemory,
} from "@t3tools/shared/AgentScope";
import { plainLogLine } from "@t3tools/shared/logLine";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { NeedsYouTracker } from "../overview/NeedsYouTracker.ts";
import { publishAppMonitors } from "./appMonitorCounts.ts";
import * as DurableJobProcess from "./DurableJobProcess.ts";
import * as ErrorLoop from "./ErrorLoop.ts";
import {
  markJobLogDelivered,
  sweepCompletedJobLogs,
  sweepJobRequests,
} from "./CompletedJobLogs.ts";
import * as WakeMatcher from "./WakeMatcher.ts";

import * as ServerConfig from "../config.ts";
import { loadStateFile } from "../persistence/stateFile.ts";
import { darwinAgentCommand } from "../process/agentScope.ts";
import { endLeftoverGroup, identifyGroup, ProcessGroup } from "../process/processGroup.ts";

export interface MonitorEvent {
  readonly monitorId: string;
  readonly threadId: ThreadId;
  readonly generation: number;
  readonly sequence: number;
  /** A combined dispatch clears exactly these sequences in one journal write. */
  readonly sequences?: ReadonlyArray<number>;
  /** The exit that may already have carried this output before a crash. */
  readonly replayedWithExit?: number;
  readonly durable?: boolean;
  /** A job that looks stuck: delivered at once, like its end. */
  readonly urgent?: boolean;
  /** Lines its wakeOn asked for, not just whatever it printed. */
  readonly picked?: boolean;
  readonly text: string;
  readonly notification: OrchestrationV2Notification;
}

type EndReason = "stopped" | "timeout";

interface RunningMonitor {
  readonly info: MonitorInfo;
  readonly generation: number;
  readonly stop: Deferred.Deferred<EndReason>;
  readonly done: Deferred.Deferred<void, MonitorError>;
  readonly cwd: string;
  readonly shutdown?: Effect.Effect<void, MonitorError>;
}

export interface StartedMonitor {
  readonly monitorId: string;
  readonly logPath?: string;
  /** Nothing was started: its `clientRequestId` names a monitor whose result was told already. */
  readonly ended?: true;
  /** A previous start reserved the key but there is no live receipt to follow. */
  readonly untracked?: true;
}

/** How a thread whose monitors outlived a restart can take them back; `denied`: no full access. */
export type MonitorRecoveryAccess = "ok" | "denied" | "gone" | "retry";
/** Clients know this event by name (`monitorNotification.ts`) and show it as the row's label. */
const NO_FULL_ACCESS = "stopped because this chat no longer has full access";

const withMemoryWarning = (summary: string, loss: "shared" | "job" | undefined) =>
  loss === "job"
    ? `Linux closed a program of this job because memory ran out. (${summary})`
    : loss === "shared"
      ? `Linux closed a program because memory ran out, possibly in another job. (${summary})`
      : summary;

/**
 * A private journal in the state dir adopts durable jobs without relaunching,
 * relaunches restartable watchers, and reports ordinary watchers lost at restart.
 */
export class MonitorService extends Context.Service<
  MonitorService,
  {
    readonly start: (
      input: MonitorStartInput & {
        readonly threadId: ThreadId;
        readonly cwd: string;
        readonly requestNamespace: string;
      },
    ) => Effect.Effect<StartedMonitor, MonitorError>;
    /**
     * Adopts recoverable durable jobs and relaunches `restartable` monitors whose
     * thread still allows them and wakes the others' threads with a notice.
     */
    readonly recover: (
      access: (threadId: ThreadId) => Effect.Effect<MonitorRecoveryAccess>,
    ) => Effect.Effect<void>;
    /**
     * Takes on a command an agent started itself, right before a planned restart ends the agent.
     * From then on it is like any durable job. The next server follows it.
     */
    readonly adopt?: (
      input: AgentJob & {
        readonly threadId: ThreadId;
        readonly command: string;
      },
    ) => Effect.Effect<string, MonitorError>;
    readonly stop: (threadId: ThreadId, monitorId: string) => Effect.Effect<boolean, MonitorError>;
    /** Cancels delivery too: user Stop must never wake the thread again. */
    readonly stopThread: (threadId: ThreadId) => Effect.Effect<void>;
    readonly list: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<MonitorInfo>>;
    /** Of every chat. */
    readonly listAll?: Effect.Effect<ReadonlyArray<MonitorInfo>>;
    /** The command line of a durable job or restartable watcher. Never shown to a client. */
    readonly commandOf?: (monitorId: string) => string | undefined;
    readonly stream: (threadId: ThreadId) => Stream.Stream<ReadonlyArray<MonitorInfo>>;
    readonly events: Stream.Stream<MonitorEvent>;
    readonly hasOpenWork: (threadId: ThreadId) => boolean;
    /** Running or recoverable jobs keep their checkout, including a nested cwd. */
    readonly ownsCwd: (directory: string) => boolean;
    readonly acknowledge: (event: MonitorEvent) => Effect.Effect<void>;
    readonly settled: Stream.Stream<ThreadId>;
    readonly canDeliver: (event: Pick<MonitorEvent, "threadId" | "generation">) => boolean;
  }
>()("t3/monitors/MonitorService") {}

const MAX_WATCHERS = 8;
const MAX_JOBS = 64;
const MAX_TEXT = 8_000;
const MAX_LINES = 50;
/** Lines kept from the start of a longer batch. The rest go to its end, where the result is. */
const MAX_FIRST_LINES = 25;
const DURABLE_WAKE_DETAIL_LIMIT = 1_500;
const TRUNCATED_LINE = " [line truncated]";
/** Whether a line goes back to its start and writes over itself, as a progress bar does. */
const redrawsItself = (line: string) => /\r[^\r]/.test(line);
/** A line within the limit: its start, or its newest text when it keeps redrawing itself. */
const boundedLine = (line: string, limit = MAX_TEXT) =>
  line.length <= limit ? line : redrawsItself(line) ? line.slice(-limit) : line.slice(0, limit);
/** A complete line, without its line end and colours. */
const shownLine = (line: string) => boundedLine(ErrorLoop.uncoloured(line)).replace(/\r$/, "");
/** A line in parts within the limit, so that a `wakeOn` also sees the end of a very long one. */
const lineParts = (line: string) =>
  line.length <= MAX_TEXT || redrawsItself(line)
    ? [boundedLine(line)]
    : line.match(new RegExp(`[^]{1,${MAX_TEXT}}`, "g"))!;
/** The complete lines of some output, and the start of the next one. */
const splitLines = (output: string) => {
  const lines = output.split("\n").flatMap(lineParts);
  const partial = lines.pop()!;
  return { complete: lines.map(shownLine), partial };
};
const DEFAULT_TIMEOUT_MS = 3_600_000;
/** Least time between two wakes of one monitor: it doubles while output keeps coming. */
const FIRST_WAKE_GAP_MS = 1_000;
const MAX_WAKE_GAP_MS = 60_000;
/** Lines the agent asked for come sooner, but a pattern that keeps matching must not wake it every second. */
const MAX_PICKED_WAKE_GAP_MS = 10_000;
/** Output read at full speed each minute; past it, reading takes a fifth of the time at most. */
const FULL_SPEED_BYTES = 1_048_576;
/** Hashes of reported lines a relaunched monitor skips; older ones may repeat. */
const MAX_DELIVERED_HASHES = 500;

const MonitorJournalEntry = Schema.Struct({
  monitorId: Schema.String,
  threadId: ThreadId,
  command: Schema.String,
  description: Schema.String,
  cwd: Schema.String,
  startedAt: Schema.Number,
  timeoutMs: Schema.NullOr(Schema.Number),
  persistent: Schema.Boolean,
  restartable: Schema.Boolean,
  silenceMs: Schema.NullOr(Schema.Number),
  silenceReported: Schema.optional(Schema.Boolean),
  /** The last notification sequence used; a relaunch continues after it, so its ids stay new. */
  sequence: Schema.Number,
  delivered: Schema.Array(Schema.String),
  lastEvent: Schema.optional(
    Schema.Struct({ lastEventAt: Schema.String, lastEventSummary: Schema.String }),
  ),
  job: Schema.optional(DurableJobProcess.DurableJob),
  watcherMemory: Schema.optionalKey(JobMemory),
  memoryLoss: Schema.optionalKey(Schema.Literals(["shared", "job"])),
  /** The command of a watcher that ends with its server, unless that one is killed. */
  shell: Schema.optional(ProcessGroup),
  wakeOn: Schema.optional(Schema.Union([Schema.String, Schema.Literal(false)])),
  requestKey: Schema.optional(Schema.String),
  fingerprint: Schema.optional(Schema.String),
  generation: Schema.optional(Schema.Number),
  stopRequested: Schema.optional(Schema.Boolean),
  adoptedFrom: Schema.optional(Schema.Array(Schema.String)),
  expectMinutes: Schema.optional(Schema.Number),
  /** The overdue wake went out; a restart never repeats it. */
  overdue: Schema.optional(Schema.Boolean),
  errors: Schema.optional(Schema.Array(ErrorLoop.ErrorLoopEntry)),
  pendingMatches: Schema.optional(
    Schema.Array(
      Schema.Struct({
        sequence: Schema.Number,
        detail: Schema.String,
        omitted: Schema.optional(Schema.Number),
      }),
    ),
  ),
  completion: Schema.optional(
    Schema.Struct({
      summary: Schema.String,
      detail: Schema.String,
      outcome: Schema.Literals(["completed", "failed", "cancelled"]),
    }),
  ),
});
type MonitorJournalEntry = typeof MonitorJournalEntry.Type;
type PendingMatch = NonNullable<MonitorJournalEntry["pendingMatches"]>[number];

// Bound even the encoded journal, including per-event metadata and JSON escaping.
// Leave room for the count when the oldest complete batches no longer fit.
function recentMatches(matches: ReadonlyArray<PendingMatch>): ReadonlyArray<PendingMatch> {
  let size = Buffer.byteLength(JSON.stringify(matches));
  if (size <= MAX_TEXT) return matches;
  let start = 0;
  let omitted = 0;
  while (start < matches.length - 1 && size + 32 > MAX_TEXT) {
    const match = matches[start++]!;
    size -= Buffer.byteLength(JSON.stringify(match)) + 1;
    omitted += 1 + (match.omitted ?? 0);
  }
  const newest = matches.slice(start);
  const first = newest[0]!;
  omitted += first.omitted ?? 0;
  const kept = { ...first, ...(omitted ? { omitted } : {}) };
  if (newest.length === 1 && Buffer.byteLength(JSON.stringify([kept])) > MAX_TEXT) {
    const chars = Array.from(kept.detail);
    let remaining = MAX_TEXT - Buffer.byteLength(JSON.stringify([{ ...kept, detail: "…" }]));
    let i = chars.length;
    while (i > 0) {
      remaining -= Buffer.byteLength(JSON.stringify(chars[i - 1])) - 2;
      if (remaining < 0) break;
      i--;
    }
    kept.detail = "…" + chars.slice(i).join("");
  }
  newest[0] = kept;
  return newest;
}

const MonitorJournalFile = Schema.fromJsonString(
  Schema.Struct({ version: Schema.Literal(1), monitors: Schema.Array(MonitorJournalEntry) }),
);
const decodeJournal = Schema.decodeUnknownOption(MonitorJournalFile);
const loadJournal = Schema.decodeUnknownEffect(MonitorJournalFile);
const encodeJournal = Schema.encodeSync(MonitorJournalFile);

const requestPart = (part: string) => `${part.length}:${part}`;

const JobReservation = Schema.fromJsonString(
  Schema.Struct({
    monitorId: Schema.String.check(Schema.isPattern(/^monitor:[a-f0-9-]{36}$/)),
  }),
);
const decodeReservation = Schema.decodeUnknownEffect(JobReservation);
const encodeReservation = Schema.encodeSync(JobReservation);
const isMonitorError = Schema.is(MonitorError);

// Old durable receipts included the provider session between the thread and request id.
const restoreReceipt = (entry: MonitorJournalEntry): MonitorJournalEntry => {
  if (entry.job === undefined || entry.requestKey === undefined) return entry;
  const thread = requestPart(entry.threadId);
  const tail = entry.requestKey.slice(thread.length);
  const length = /^(\d+):/.exec(tail);
  if (length === null) return entry;
  const request = tail.slice(length[0].length + Number(length[1]));
  return request ? { ...entry, requestKey: thread + request } : entry;
};

/** A short, stable fingerprint of a reported line (FNV-1a plus length). */
const lineHash = (line: string) => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < line.length; index++) {
    hash ^= line.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `${line.length}:${hash.toString(16)}`;
};

/** Time since `then`, also when the computer's clock was set back past it: held output goes out. */
const sinceMs = (then: number, now: number) => (now < then ? Infinity : now - then);

/** Milliseconds since the computer started. They pass while it sleeps, when process timers can
 * stand still, and they don't jump when its clock is corrected. */
export const HostUptime = Context.Reference<Effect.Effect<number>>("t3/monitors/HostUptime", {
  defaultValue: () => Effect.sync(() => NodeOS.uptime() * 1_000),
});

// Only the saved start tells how long a job ran before a restart. From then on a clock that
// is set ahead or back must not end a job early or late. Sleep shows within a minute.
const waitForDeadline = Effect.fnUntraced(function* (startedAt: number, duration: number) {
  const uptime = yield* HostUptime;
  const before = Math.max(0, (yield* Clock.currentTimeMillis) - startedAt);
  const from = yield* uptime;
  let elapsed = before;
  while (elapsed < duration) {
    const wait = Math.min(60_000, duration - elapsed);
    yield* Effect.sleep(wait);
    elapsed = Math.max(elapsed + wait, before + (yield* uptime) - from);
  }
  return elapsed;
});

const formatQuiet = (ms: number) =>
  ms >= 3_600_000
    ? `${Math.round(ms / 360_000) / 10} h`
    : ms >= 600_000 || ms % 60_000 === 0
      ? `${Math.round(ms / 60_000)} min`
      : `${Math.round(ms / 1_000)} s`;
/** Longer descriptions are accepted and shortened, so an agent never fails on a long label. */
const MAX_DESCRIPTION_LENGTH = 200;

const make = Effect.gen(function* () {
  const ownership = yield* ExecutionResources.ExecutionResources;
  const jobs = yield* DurableJobProcess.DurableJobProcess;
  const retryJobIo = <A>(effect: Effect.Effect<A, MonitorError>) =>
    effect.pipe(
      Effect.tapError((error) => Effect.logWarning("Durable job I/O failed; retrying", error)),
      Effect.retry(Schedule.spaced("1 second").pipe(Schedule.upTo({ times: 2 }))),
    );
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  // What a command starts with: the login environment, without what configures this server.
  const commandEnvironment = yield* mergeProviderInstanceEnvironment(undefined, environment);
  const agentScope = yield* AgentScope;
  const checkMemory = (memory: JobMemory | undefined) =>
    memory && agentScope.jobOom
      ? agentScope
          .jobOom(memory)
          .pipe(
            Effect.timeoutOrElse({ duration: "1 second", orElse: () => Effect.succeed(undefined) }),
          )
      : Effect.succeed(undefined);
  const crypto = yield* Crypto.Crypto;
  const serviceScope = yield* Scope.Scope;
  const roster = yield* SubscriptionRef.make<ReadonlyArray<MonitorInfo>>([]);
  const events = yield* Queue.unbounded<MonitorEvent>();
  const running = new Map<string, RunningMonitor>();
  const startingCwds = new Map<symbol, { cwd: string; threadId: ThreadId }>();
  const pending = new Map<string, ThreadId>();
  const settled = yield* PubSub.unbounded<ThreadId>();
  const eventKey = (event: Pick<MonitorEvent, "monitorId" | "sequence">) =>
    `${event.monitorId}:${event.sequence}`;
  /** Overview lists a monitor that died until the person opens or archives its chat. */
  const recordDied = (saved: Pick<MonitorJournalEntry, "monitorId" | "threadId" | "description">) =>
    Effect.gen(function* () {
      (yield* NeedsYouTracker).recordDiedMonitor({
        threadId: saved.threadId,
        monitorId: saved.monitorId,
        description: saved.description,
        at: yield* DateTime.now,
      });
    });
  const publishWatcherEvent = (
    entry: Pick<
      MonitorJournalEntry,
      "monitorId" | "threadId" | "description" | "generation" | "sequence" | "wakeOn"
    >,
    summary: string,
    detail: string,
    outcome: OrchestrationV2Notification["outcome"],
    urgent = false,
    sequences?: ReadonlyArray<number>,
    replayedWithExit?: number,
  ) =>
    Effect.gen(function* () {
      const { monitorId, threadId, description, generation = 0, sequence } = entry;
      const event: MonitorEvent = {
        monitorId,
        threadId,
        generation,
        sequence,
        ...(sequences ? { sequences } : {}),
        ...(replayedWithExit === undefined ? {} : { replayedWithExit }),
        ...(urgent ? { urgent } : {}),
        ...(typeof entry.wakeOn === "string" ? { picked: true } : {}),
        text: `Monitor "${description}" (${monitorId}): ${summary}${detail ? `\n${detail}` : ""}`,
        notification: {
          source: { kind: "monitor" },
          outcome,
          summary: `${description}: ${summary}`,
          ...(detail ? { detail } : {}),
        },
      };
      pending.set(eventKey(event), threadId);
      yield* Queue.offer(events, event);
    });
  const replayMatches = (entry: MonitorJournalEntry) => {
    const matches = entry.pendingMatches ?? [];
    const last = matches.at(-1);
    if (!last) return Effect.void;
    // Even a busy thread must see one message with the original batch's last ID.
    const omitted = matches[0]?.omitted;
    const detail =
      (omitted ? `[${omitted} omitted]\n` : "") + matches.map((m) => m.detail).join("\n");
    return publishWatcherEvent(
      { ...entry, sequence: last.sequence },
      "output",
      detail,
      "updated",
      true,
      matches.length > 1 ? matches.map((m) => m.sequence) : undefined,
      entry.completion === undefined ? undefined : entry.sequence,
    );
  };
  // A monitor that outlived a restart counts until `recover` relaunches it or
  // reports it, so a delegated task waiting on it is not settled in between.
  const hasOpenWork = (threadId: ThreadId) =>
    [...startingCwds.values()].some((entry) => entry.threadId === threadId) ||
    [...running.values()].some((entry) => entry.info.threadId === threadId) ||
    [...pending.values()].some((id) => id === threadId) ||
    [...recoverable.values()].some((entry) => entry.threadId === threadId);
  const notifySettled = (threadId: ThreadId) =>
    hasOpenWork(threadId) ? Effect.void : PubSub.publish(settled, threadId).pipe(Effect.asVoid);
  const generations = new Map<ThreadId, number>();
  const requests = new Map<
    string,
    { readonly fingerprint: string; readonly monitorId: string; readonly logPath?: string }
  >();
  const lock = yield* Semaphore.make(1);

  // Ordinary watchers use best-effort persistence; durable work starts only after a saved receipt.
  const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
  const pathService = yield* Path.Path;
  const stateDir = Option.isSome(serverConfig) ? serverConfig.value.stateDir : undefined;
  const journalPath =
    stateDir !== undefined && Option.isSome(fileSystem)
      ? pathService.join(stateDir, "monitors.json")
      : undefined;
  const journal = new Map<string, MonitorJournalEntry>();
  const reserveRequests = restartJobsEnabled(environment, platform);
  let reservationsPresent = reserveRequests ? true : undefined;
  // Spend the key before spawning anything. Only the live journal can authorize
  // adoption. A reservation alone (even a torn one) must never authorize a second attempt.
  // `giveBack` is for a start that failed before its command could run.
  const checkJobRequest = (dir: string, requestKey: string, monitorId: string, reserve: boolean) =>
    Effect.gen(function* () {
      if (Option.isNone(fileSystem)) return yield* new MonitorError({ reason: "storage" });
      const fs = fileSystem.value;
      const directory = pathService.join(dir, "job-requests");
      // A server with the experiment off only checks for an earlier installation once.
      reservationsPresent ??= yield* fs.exists(directory);
      if (!reservationsPresent) return {};
      const key = Hex.encode(yield* crypto.digest("SHA-256", new TextEncoder().encode(requestKey)));
      const path = pathService.join(directory, key);
      if (reserve) {
        yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
        const mine = yield* fs.open(path, { flag: "wx", mode: 0o600 }).pipe(
          Effect.catchIf(
            (error) => error.reason._tag === "AlreadyExists",
            () => Effect.undefined,
          ),
        );
        if (mine !== undefined) {
          const giveBack = fs.remove(path, { force: true }).pipe(Effect.ignoreCause);
          // A full disk leaves the new file behind, empty.
          yield* mine
            .writeAll(new TextEncoder().encode(encodeReservation({ monitorId })))
            .pipe(Effect.onError(() => giveBack));
          return { giveBack };
        }
      }
      // Turning the experiment off must not make an old retry a new command.
      const saved = yield* fs.readFileString(path).pipe(
        Effect.catchIf(
          (error) => !reserve && error.reason._tag === "NotFound",
          () => Effect.undefined,
        ),
      );
      if (saved === undefined) return {};
      const { monitorId: earlier } = yield* decodeReservation(saved);
      // Also when the retry words it differently: it needs to hear about the earlier run.
      return {
        prior: {
          monitorId: earlier,
          logPath: pathService.join(dir, "jobs", earlier.replace(":", "-"), "output.log"),
          untracked: true as const,
        },
      };
    }).pipe(
      Effect.scoped,
      Effect.timeout("5 seconds"),
      Effect.mapError((cause) =>
        isMonitorError(cause) ? cause : new MonitorError({ reason: "storage", cause }),
      ),
    );
  const journalLock = yield* Semaphore.make(1);
  /** Something changed after the last save that worked began. */
  let unsaved = false;
  const markUnsaved = Effect.sync(() => {
    unsaved = true;
  });
  const persistJournal = Effect.gen(function* () {
    unsaved = false;
    if (journalPath === undefined || stateDir === undefined || Option.isNone(fileSystem)) return;
    const fs = fileSystem.value;
    const partial = `${journalPath}.partial`;
    yield* fs
      .makeDirectory(stateDir, { recursive: true })
      .pipe(
        Effect.andThen(
          fs.writeFileString(
            partial,
            encodeJournal({ version: 1, monitors: [...journal.values()] }),
            { mode: 0o600 },
          ),
        ),
        Effect.andThen(fs.chmod(partial, 0o600)),
        Effect.andThen(fs.rename(partial, journalPath)),
      );
  }).pipe(
    Effect.onError(() => markUnsaved),
    journalLock.withPermits(1),
    (save) => Effect.andThen(markUnsaved, save),
  );
  const saveJournal = persistJournal.pipe(
    Effect.timeoutOption("5 seconds"),
    Effect.asVoid,
    Effect.catchCause((cause) => Effect.logWarning("Could not save the monitor journal", cause)),
  );
  let savingAgain = false;
  /** Saves now, else each minute: a monitor that ended must not come back after a restart. */
  const writeJournal = saveJournal.pipe(
    Effect.andThen(
      Effect.suspend(() => {
        if (!unsaved || savingAgain) return Effect.void;
        savingAgain = true;
        return Effect.sleep("1 minute").pipe(
          Effect.andThen(Effect.suspend(() => (unsaved ? saveJournal : Effect.void))),
          Effect.repeat({ while: () => unsaved }),
          Effect.ensuring(
            Effect.sync(() => {
              savingAgain = false;
            }),
          ),
          Effect.forkIn(serviceScope),
        );
      }),
    ),
    Effect.asVoid,
  );
  yield* Effect.addFinalizer(() => Effect.suspend(() => (unsaved ? saveJournal : Effect.void)));
  const journalPut = (entry: MonitorJournalEntry, required = false) =>
    journalPath === undefined
      ? Effect.void
      : Effect.suspend(() => {
          journal.set(entry.monitorId, entry);
          return required
            ? persistJournal.pipe(
                Effect.mapError((cause) => new MonitorError({ reason: "storage", cause })),
                Effect.timeoutOrElse({
                  duration: "5 seconds",
                  orElse: () => Effect.fail(new MonitorError({ reason: "storage" })),
                }),
              )
            : writeJournal;
        });
  const journalRemove = (monitorId: string) =>
    journalPath === undefined || !journal.has(monitorId)
      ? Effect.void
      : Effect.suspend(() => {
          journal.delete(monitorId);
          return writeJournal;
        });
  // Monitors the previous server left running, until `recover` takes them back.
  const recoverable = new Map<string, MonitorJournalEntry>();
  /** The journal cannot be read or moved aside, so nothing may be written over it. */
  let journalUnavailable = false;
  /** Jobs of an earlier server may be running that no journal names. */
  let unknownJobs = false;
  if (journalPath !== undefined && Option.isSome(fileSystem)) {
    const saved = yield* loadStateFile({
      filePath: journalPath,
      decode: loadJournal,
      empty: undefined,
      onSetAside: () => {
        unknownJobs = true;
      },
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem.value),
      Effect.catch((cause) =>
        Effect.suspend(() => {
          journalUnavailable = true;
          unknownJobs = true;
          return Effect.logError("The monitor journal cannot be read", { journalPath, cause });
        }),
      ),
    );
    if (saved !== undefined) {
      for (const savedEntry of saved.monitors) {
        const entry = restoreReceipt(
          savedEntry.restartable && !savedEntry.job && savedEntry.pendingMatches
            ? { ...savedEntry, pendingMatches: recentMatches(savedEntry.pendingMatches) }
            : savedEntry,
        );
        recoverable.set(entry.monitorId, entry);
        journal.set(entry.monitorId, entry);
        if (entry.generation !== undefined)
          generations.set(
            entry.threadId,
            Math.max(generations.get(entry.threadId) ?? 0, entry.generation),
          );
        if (entry.requestKey !== undefined && entry.fingerprint !== undefined) {
          requests.set(entry.requestKey, {
            fingerprint: entry.fingerprint,
            monitorId: entry.monitorId,
            ...(entry.job ? { logPath: entry.job.logPath } : {}),
          });
        }
      }
    }
  }
  const cleanCompletedLogs = lock
    .withPermit(
      Effect.gen(function* () {
        // An unreadable journal cannot authorize deleting unknown recovery state.
        if (
          unknownJobs ||
          stateDir === undefined ||
          journalPath === undefined ||
          Option.isNone(fileSystem)
        )
          return;
        const now = yield* Clock.currentTimeMillis;
        const persisted = yield* fileSystem.value.readFileString(journalPath).pipe(
          Effect.map(decodeJournal),
          Effect.catchIf(
            (error) => error.reason._tag === "NotFound",
            () => Effect.succeed(null),
          ),
        );
        if (persisted !== null && Option.isNone(persisted)) return;
        const diskProtected = new Set(
          (persisted === null ? [] : persisted.value.monitors).flatMap((entry) =>
            entry.job === undefined ? [] : [pathService.dirname(entry.job.logPath)],
          ),
        );
        const protects = (logPath: string | undefined, directory: string) =>
          logPath !== undefined && pathService.dirname(logPath) === directory;
        const logs = yield* Effect.tryPromise(() =>
          sweepCompletedJobLogs({
            root: pathService.join(stateDir, "jobs"),
            now,
            includeLegacy: persisted !== null,
            isProtected: (directory) =>
              diskProtected.has(directory) ||
              [...journal.values(), ...recoverable.values()].some((entry) =>
                protects(entry.job?.logPath, directory),
              ) ||
              [...running.values()].some((entry) => protects(entry.info.logPath, directory)),
          }),
        );
        const keys = yield* Effect.tryPromise(() =>
          sweepJobRequests(pathService.join(stateDir, "job-requests"), now),
        );
        const failures = [...logs.failures, ...keys.failures];
        if (failures.length > 0)
          yield* Effect.logWarning("Some old job logs could not be deleted", {
            removed: logs.removed + keys.removed,
            failed: failures.length,
            first: failures[0],
          });
      }),
    )
    .pipe(
      Effect.catch((cause) => Effect.logWarning("Could not expire completed job logs", { cause })),
    );
  yield* cleanCompletedLogs;
  yield* Effect.sleep("1 hour").pipe(
    Effect.andThen(cleanCompletedLogs),
    Effect.forever,
    Effect.forkIn(serviceScope),
  );
  const savedMonitorInfo = (saved: MonitorJournalEntry): MonitorInfo => ({
    ...saved.lastEvent,
    monitorId: saved.monitorId,
    threadId: saved.threadId,
    description: saved.description,
    startedAt: saved.startedAt,
    timeoutMs: saved.timeoutMs,
    persistent: saved.persistent,
    ...(saved.job === undefined
      ? { restartable: saved.restartable, silenceMs: saved.silenceMs }
      : { durable: true, logPath: saved.job.logPath }),
    ...(saved.adoptedFrom === undefined ? {} : { adoptedFrom: saved.adoptedFrom }),
  });
  const publishRoster = () =>
    Effect.suspend(() => {
      const entries: ReadonlyArray<MonitorInfo> = [
        ...[...running.values()].map((entry) => entry.info),
        ...[...recoverable.values()].flatMap((saved) =>
          (saved.job === undefined && !saved.restartable) || saved.completion !== undefined
            ? []
            : [
                {
                  ...savedMonitorInfo(saved),
                  state:
                    saved.stopRequested === true ? ("stopping" as const) : ("recovering" as const),
                },
              ],
        ),
      ];
      // Shells receive notification summaries. Only the monitor stream carries output.
      publishAppMonitors(entries);
      return SubscriptionRef.set(roster, entries);
    });
  yield* publishRoster();

  const progressEvent = (description: string, summary: string, detail: string) => {
    const line =
      summary === "output"
        ? plainLogLine(detail.trimEnd().split("\n").at(-1)?.trim() || summary)
        : summary;
    const prefix = description.length < 64 ? `${description}: ` : "";
    return Effect.map(DateTime.now, (at) => ({
      lastEventAt: DateTime.formatIso(at),
      lastEventSummary: `${prefix}${line}`.trim().slice(0, 120).toWellFormed().trimEnd(),
    }));
  };
  const updateProgress = (monitorId: string, lastEvent: MonitorJournalEntry["lastEvent"]) => {
    const entry = running.get(monitorId);
    if (entry === undefined || lastEvent === undefined) return Effect.void;
    running.set(monitorId, { ...entry, info: { ...entry.info, ...lastEvent } });
    return publishRoster();
  };

  const followDurable = (
    saved: MonitorJournalEntry & { readonly job: DurableJobProcess.DurableJob },
  ) =>
    Effect.gen(function* () {
      const info = savedMonitorInfo(saved);
      const stop = yield* Deferred.make<EndReason>();
      const done = yield* Deferred.make<void, MonitorError>();
      // Both the follower and the caller can win the race to stop a running job. Save the
      // intent in their shared shutdown so a restart during TERM retries only the stop.
      const shutdown = yield* Effect.cached(
        Effect.gen(function* () {
          if (yield* Deferred.isDone(stop)) {
            const latest = journal.get(saved.monitorId);
            if (latest)
              // Before the signal, but a disk that hangs must not keep the job running.
              yield* journalPut({ ...latest, stopRequested: true }).pipe(
                Effect.forkIn(serviceScope, { startImmediately: true }),
                Effect.flatMap(Fiber.await),
                Effect.timeoutOption("250 millis"),
              );
          }
          yield* jobs.stop(saved.job);
        }),
      );
      const generation = generations.get(saved.threadId) ?? saved.generation ?? 0;
      generations.set(saved.threadId, generation);
      running.set(saved.monitorId, { info, stop, done, generation, cwd: saved.cwd, shutdown });
      recoverable.delete(saved.monitorId);
      yield* publishRoster();
      let current = saved;
      const save = (entry: typeof current, detail?: string) =>
        retryJobIo(
          Effect.suspend(() => {
            // Acknowledgments may arrive while this follower reads the log.
            const latest = journal.get(saved.monitorId);
            const pendingMatches = latest?.pendingMatches ?? [];
            return journalPut(
              {
                ...entry,
                ...(latest?.stopRequested ? { stopRequested: true } : {}),
                pendingMatches:
                  detail === undefined || pendingMatches.at(-1)?.sequence === entry.sequence
                    ? pendingMatches
                    : [...pendingMatches, { sequence: entry.sequence, detail }],
              },
              true,
            );
          }),
        );
      const watch = Effect.gen(function* () {
        let cursor = current.job;
        let lines: string[] = [];
        let length = 0;
        /** Matching lines that no longer fit into this wake. */
        let omitted = 0;
        let lastFlush = yield* Clock.currentTimeMillis;
        const publish = (
          summary: string,
          detail: string,
          outcome: OrchestrationV2Notification["outcome"],
          sequence = current.sequence,
          urgent = false,
        ) =>
          Effect.gen(function* () {
            const event: MonitorEvent = {
              monitorId: saved.monitorId,
              threadId: saved.threadId,
              generation,
              sequence,
              durable: true,
              ...(urgent ? { urgent } : {}),
              ...(typeof saved.wakeOn === "string" ? { picked: true } : {}),
              text: `Monitor "${saved.description}" (${saved.monitorId}): ${summary}${detail ? `\n${detail}` : ""}`,
              notification: {
                source: { kind: "monitor" },
                outcome,
                summary: `${saved.description}: ${summary}`,
                ...(detail ? { detail } : {}),
              },
            };
            const key = eventKey(event);
            if (pending.has(key)) return;
            pending.set(key, saved.threadId);
            yield* Queue.offer(events, event);
          });
        const emit = (
          summary: string,
          detail: string,
          outcome: OrchestrationV2Notification["outcome"],
          urgent = false,
        ) =>
          Effect.gen(function* () {
            const terminal =
              outcome === "completed" || outcome === "failed" || outcome === "cancelled";
            if (terminal) {
              const match = journal.get(saved.monitorId)?.pendingMatches?.at(-1)?.detail;
              if (match !== undefined && !detail.includes(match)) detail += `\n${match}`;
            }
            current = {
              ...current,
              sequence: current.sequence + 1,
              ...(terminal
                ? {}
                : { lastEvent: yield* progressEvent(saved.description, summary, detail) }),
              ...(terminal ? { completion: { summary, detail, outcome } } : {}),
            };
            yield* save(current);
            if (!terminal) yield* updateProgress(saved.monitorId, current.lastEvent);
            yield* publish(summary, detail, outcome, current.sequence, urgent);
          });
        if (current.completion !== undefined) {
          // Reuse the event id until delivery acknowledges it; orchestration deduplicates it.
          yield* publish(
            current.completion.summary,
            current.completion.detail,
            current.completion.outcome,
          );
          return;
        }
        for (const match of journal.get(saved.monitorId)?.pendingMatches ?? []) {
          yield* publish("output", match.detail, "updated", match.sequence);
        }
        // Saved with the cursor: the restored state covers exactly the lines before it.
        const errors = ErrorLoop.makeDetector({ rewake: true, saved: saved.errors });
        const withErrors = (entry: typeof current) => {
          const list = errors.snapshot();
          return list.length === 0 ? entry : { ...entry, errors: list };
        };
        const { expectMinutes, timeoutMs } = saved;
        let overdueAfter: number | undefined;
        const flushMatches = Effect.gen(function* () {
          const detail = lines.join("\n") + (omitted > 0 ? `\n[${omitted} more in the log]` : "");
          const next = withErrors({
            ...current,
            lastEvent: yield* progressEvent(saved.description, "output", detail),
            sequence: current.sequence + 1,
            job: cursor,
          });
          // Commit the batch and its cursor together before delivery can acknowledge it.
          current = next;
          yield* save(current, detail);
          yield* updateProgress(saved.monitorId, current.lastEvent);
          yield* publish("output", detail, "updated", current.sequence);
          lines = [];
          length = 0;
          omitted = 0;
          lastFlush = yield* Clock.currentTimeMillis;
        }).pipe(Effect.uninterruptible);
        /** A stuck-job wake, after the matches batched before it and with their checkpoint. */
        const notice = (summary: string, update: Partial<MonitorJournalEntry> = {}) =>
          Effect.gen(function* () {
            if (lines.length > 0) yield* flushMatches;
            current = withErrors({ ...current, ...update, job: cursor });
            yield* emit(summary, "", "updated", true);
          });
        const matchingOff = (error: MonitorError) =>
          Effect.logWarning("Monitor output matching disabled", {
            monitorId: saved.monitorId,
            error,
          }).pipe(
            Effect.andThen(
              emit(
                "wakeOn disabled",
                "Output matching failed or took too long. The job is still running; its log and exit notice remain available.",
                "updated",
              ),
            ),
          );
        const follow = Effect.gen(function* () {
          if (expectMinutes !== undefined && current.overdue !== true)
            yield* waitForDeadline(saved.startedAt, ErrorLoop.overdueAfterMs(expectMinutes)).pipe(
              Effect.tap((ranMs) => Effect.sync(() => (overdueAfter = ranMs))),
              Effect.forkScoped({ startImmediately: true }),
            );
          let match =
            typeof saved.wakeOn !== "string"
              ? undefined
              : yield* WakeMatcher.make(saved.wakeOn).pipe(
                  Effect.catch((error) => matchingOff(error).pipe(Effect.as(undefined))),
                );
          while (true) {
            const read = yield* retryJobIo(jobs.read(cursor));
            const { complete, partial } = splitLines(cursor.partial + read.output);
            if (match !== undefined && complete.length > 0) {
              const matched = yield* match(complete).pipe(
                Effect.catch((error) => {
                  match = undefined;
                  return matchingOff(error).pipe(Effect.as([]));
                }),
              );
              for (const [index, line] of matched.entries()) {
                const bounded = ErrorLoop.lastDrawn(line);
                const separatorLength = lines.length > 0 ? 1 : 0;
                const available = DURABLE_WAKE_DETAIL_LIMIT - length - separatorLength;
                if (
                  lines.length === 10 ||
                  (bounded.length > available && available < TRUNCATED_LINE.length)
                ) {
                  omitted += matched.length - index;
                  break;
                }
                const detail =
                  bounded.length <= available
                    ? bounded
                    : bounded.slice(0, available - TRUNCATED_LINE.length) + TRUNCATED_LINE;
                length += separatorLength + detail.length;
                lines.push(detail);
              }
            }
            cursor = { ...saved.job, offset: read.offset, partial };
            const now = yield* Clock.currentTimeMillis;
            errors.observe(complete, now);
            const ended =
              read.end && (read.exitCode !== undefined || !(yield* retryJobIo(jobs.alive(cursor))));
            if (
              lines.length > 0 &&
              (ended || (sinceMs(lastFlush, now) >= 5_000 && (yield* Queue.size(events)) < 128))
            ) {
              yield* flushMatches;
            }
            if (ended) return read.exitCode;
            // A backlog read after the job exited is not news; its exit notice follows.
            if (read.exitCode === undefined) {
              const loop = errors.take(now);
              if (loop !== undefined) yield* notice(ErrorLoop.loopSummary(loop));
              if (
                expectMinutes !== undefined &&
                overdueAfter !== undefined &&
                current.overdue !== true &&
                (timeoutMs === null || overdueAfter < timeoutMs)
              ) {
                const tail = yield* jobs.tail(cursor).pipe(Effect.orElseSucceed(() => ""));
                yield* notice(
                  ErrorLoop.overdueSummary({
                    ranMs: overdueAfter,
                    expectMinutes,
                    lastLine: ErrorLoop.lastOutputLine(tail),
                  }),
                  { overdue: true },
                );
              }
            }
            if (lines.length === 0) {
              current = withErrors({ ...current, job: cursor });
              if (read.end && cursor.offset !== journal.get(saved.monitorId)?.job?.offset)
                yield* save(current);
            }
            if (!read.end) {
              yield* Effect.yieldNow;
              continue;
            }
            yield* Effect.sleep("1 second");
          }
        }).pipe(Effect.scoped);
        const timedOut =
          timeoutMs === null
            ? Effect.never
            : Effect.gen(function* () {
                yield* waitForDeadline(saved.startedAt, timeoutMs);
                // It may have ended by itself while no server was there to see it.
                const exitCode = yield* jobs.read(current.job).pipe(
                  Effect.timeout("5 seconds"),
                  Effect.map((read) => read.exitCode),
                  Effect.orElseSucceed(() => undefined),
                );
                return exitCode === undefined ? { reason: "timeout" as const } : { exitCode };
              });
        const result = yield* Effect.raceFirst(
          follow.pipe(Effect.map((exitCode) => ({ exitCode }))),
          Effect.raceFirst(
            Deferred.await(stop).pipe(Effect.map((reason) => ({ reason }))),
            timedOut,
          ),
        );
        // The supervisor keeps memory.events alive. Save a positive finding before
        // reaping it so a crash between cleanup and delivery cannot erase it.
        const loss =
          current.memoryLoss ??
          ("reason" in result && result.reason === "stopped"
            ? undefined
            : yield* checkMemory(current.job.memory));
        if (loss && !current.memoryLoss) {
          current = { ...current, memoryLoss: loss };
          yield* save(current);
        }
        yield* shutdown;
        const tail = yield* jobs
          .tail(current.job)
          .pipe(
            Effect.orElseSucceed(() => "Output unavailable; read the log after storage recovers."),
          );
        // Matches still waiting for their turn come with the end.
        const held = lines.filter((line) => !tail.includes(line));
        const adopted = saved.job.adopted === true;
        if (!adopted && !("reason" in result) && result.exitCode === undefined)
          yield* recordDied(saved);
        const summary =
          "reason" in result
            ? result.reason === "stopped"
              ? "stopped"
              : "timed out"
            : result.exitCode !== undefined
              ? `exited with code ${result.exitCode}`
              : adopted
                ? "ended (exit code unknown)"
                : "process disappeared without an exit receipt";
        yield* emit(
          withMemoryWarning(summary, loss),
          [`Log: ${current.job.logPath}`, tail, ...held].join("\n"),
          "reason" in result && result.reason === "stopped"
            ? "cancelled"
            : loss !== "job" && "exitCode" in result && (result.exitCode === 0 || adopted)
              ? "completed"
              : "failed",
        );
      }).pipe(
        Effect.onExit((exit) =>
          Effect.gen(function* () {
            // Failed reads or storage writes retain ownership and can be adopted again.
            // Scope shutdown leaves the detached process and the on-disk receipt untouched.
            if (Exit.isFailure(exit) && journal.has(saved.monitorId))
              recoverable.set(saved.monitorId, {
                ...current,
                ...(journal.get(saved.monitorId)?.stopRequested === true
                  ? { stopRequested: true }
                  : {}),
              });
            running.delete(saved.monitorId);
            yield* publishRoster();
            yield* notifySettled(saved.threadId);
            yield* Deferred.done(done, exit);
          }),
        ),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : Effect.logWarning("Durable monitor follower failed; job retained for recovery", {
                monitorId: saved.monitorId,
                cause,
              }),
        ),
      );
      yield* Effect.forkIn(watch, serviceScope);
    });

  const admitStart =
    (input: { cwd: string; threadId: ThreadId }) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) => {
      const key = Symbol();
      return Effect.acquireUseRelease(
        Effect.sync(() => startingCwds.set(key, input)),
        () => lock.withPermit(effect),
        () =>
          Effect.suspend(() => {
            startingCwds.delete(key);
            return notifySettled(input.threadId);
          }),
      );
    };

  const start = (
    input: Parameters<MonitorService["Service"]["start"]>[0] & {
      /** Relaunching a journaled monitor after a restart: same id, clock and history. */
      readonly resume?: MonitorJournalEntry;
    },
  ): Effect.Effect<StartedMonitor, MonitorError> =>
    admitStart(input)(
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          // Never overwrite receipts we could not read, or call unknown ownership empty.
          if (journalUnavailable) return yield* new MonitorError({ reason: "storage" });
          const resume = input.resume;
          if (
            resume !== undefined &&
            (!recoverable.has(resume.monitorId) ||
              (generations.get(resume.threadId) ?? 0) !== (resume.generation ?? 0))
          ) {
            return { monitorId: resume.monitorId };
          }
          if (
            input.durable === true &&
            (input.restartable === true || input.silenceMs !== undefined)
          ) {
            return yield* new MonitorError({ reason: "invalid-options" });
          }
          if (typeof input.wakeOn === "string") {
            const source = input.wakeOn;
            yield* Effect.try({
              try: () => new RegExp(source),
              catch: () => new MonitorError({ reason: "invalid-options" }),
            });
          }
          let requestKey = resume?.requestKey;
          let fingerprint = resume?.fingerprint;
          if (input.clientRequestId !== undefined) {
            // Recoverable jobs belong to the chat across provider sessions.
            requestKey = (
              input.restartable === true || input.durable === true
                ? [input.threadId, input.clientRequestId]
                : [input.threadId, input.requestNamespace, input.clientRequestId]
            )
              .map(requestPart)
              .join("");
            fingerprint = yield* crypto
              .digest(
                "SHA-256",
                new TextEncoder().encode(
                  [
                    input.command,
                    input.description,
                    String(input.timeoutMs ?? ""),
                    String(input.persistent ?? false),
                    String(input.restartable ?? false),
                    String(input.durable ?? false),
                    input.wakeOn === undefined
                      ? "none"
                      : input.wakeOn === false
                        ? "exit"
                        : `regex:${input.wakeOn}`,
                    String(input.silenceMs ?? ""),
                    input.cwd,
                    // Absent for older receipts, so their fingerprints still match.
                    ...(input.expectMinutes === undefined ? [] : [`expect:${input.expectMinutes}`]),
                  ]
                    .map((part) => `${part.length}:${part}`)
                    .join(""),
                ),
              )
              .pipe(
                Effect.map(Hex.encode),
                Effect.mapError((cause) => new MonitorError({ reason: "spawn", cause })),
              );
            // The in-memory cache is bounded. The journal still owns a live watcher's receipt.
            const cached = requests.get(requestKey);
            const previous =
              cached ??
              (input.restartable === true || input.durable === true
                ? [...journal.values()].find((entry) => entry.requestKey === requestKey)
                : undefined);
            if (previous !== undefined) {
              if (previous.fingerprint !== fingerprint) {
                return yield* new MonitorError({ reason: "invalid-request" });
              }
              const { monitorId } = previous;
              const logPath = "job" in previous ? previous.job?.logPath : cached?.logPath;
              // The retry of a lost answer still has its result coming; anything later is another run.
              const ended =
                !running.has(monitorId) &&
                !recoverable.has(monitorId) &&
                ![...pending.keys()].some((key) => key.startsWith(`${monitorId}:`));
              return {
                monitorId,
                ...(logPath === undefined ? {} : { logPath }),
                ...(ended ? { ended } : {}),
              };
            }
          }
          const receipt =
            requestKey === undefined || fingerprint === undefined
              ? undefined
              : { requestKey, fingerprint };
          // Eight is for watchers, which wake the agent. Jobs are its work: only a loop starts 64.
          const durable = input.durable === true;
          const alike =
            [...running.values()].filter(
              ({ info }) => info.threadId === input.threadId && (info.durable === true) === durable,
            ).length +
            [...recoverable.values()].filter(
              (entry) =>
                entry.threadId === input.threadId &&
                (entry.job !== undefined) === durable &&
                entry.monitorId !== input.resume?.monitorId,
            ).length;
          if (alike >= (durable ? MAX_JOBS : MAX_WATCHERS)) {
            return yield* new MonitorError({ reason: "limit", ...(durable ? { durable } : {}) });
          }
          const monitorId =
            input.resume?.monitorId ??
            `monitor:${yield* crypto.randomUUIDv4().pipe(Effect.mapError((cause) => new MonitorError({ reason: "spawn", cause })))}`;
          // A retry can lose the durable option. Check the original chat-wide key even when
          // the retry would normally be scoped to one provider session.
          let giveBackKey: Effect.Effect<void> = Effect.void;
          if (input.clientRequestId !== undefined && stateDir && journalPath) {
            const { prior, giveBack } = yield* checkJobRequest(
              stateDir,
              requestPart(input.threadId) + requestPart(input.clientRequestId),
              monitorId,
              reserveRequests && input.durable === true,
            );
            // A job that still runs is followed by its exact request only, as above.
            if (prior && (running.has(prior.monitorId) || recoverable.has(prior.monitorId)))
              return yield* new MonitorError({ reason: "invalid-request" });
            if (prior) return prior;
            if (giveBack) giveBackKey = giveBack;
          }
          if (input.durable === true) {
            if (stateDir === undefined || journalPath === undefined) {
              return yield* new MonitorError({ reason: "spawn" });
            }
            const job = yield* jobs
              .start({
                directory: pathService.join(stateDir, "jobs", monitorId.replace(":", "-")),
                command: input.command,
                cwd: input.cwd,
              })
              .pipe(Effect.onError(() => giveBackKey));
            const saved = {
              monitorId,
              threadId: input.threadId,
              command: input.command,
              description: input.description.slice(0, MAX_DESCRIPTION_LENGTH),
              cwd: input.cwd,
              startedAt: yield* Clock.currentTimeMillis,
              timeoutMs: input.timeoutMs ?? null,
              persistent: input.persistent ?? true,
              restartable: false,
              silenceMs: null,
              sequence: 0,
              delivered: [],
              job,
              generation: generations.get(input.threadId) ?? 0,
              ...(input.wakeOn === undefined ? {} : { wakeOn: input.wakeOn }),
              ...(input.expectMinutes === undefined ? {} : { expectMinutes: input.expectMinutes }),
              ...receipt,
            };
            yield* journalPut(saved, true).pipe(
              Effect.andThen(
                Effect.suspend(() => {
                  // From here on the command may run, whatever `release` answers.
                  giveBackKey = Effect.void;
                  return jobs.release(job);
                }),
              ),
              Effect.onError(() =>
                jobs.stop(job).pipe(
                  Effect.andThen(journalRemove(monitorId)),
                  Effect.andThen(Effect.suspend(() => giveBackKey)),
                  Effect.catchCause((cause) =>
                    Effect.logWarning("Could not clean up a failed durable start", cause),
                  ),
                ),
              ),
            );
            if (receipt !== undefined)
              requests.set(receipt.requestKey, {
                fingerprint: receipt.fingerprint,
                monitorId,
                logPath: job.logPath,
              });
            yield* followDurable(saved);
            return { monitorId, logPath: job.logPath };
          }
          const childScope = yield* Scope.fork(serviceScope, "sequential");
          const shell =
            platform === "win32"
              ? (environment.ComSpec ?? "cmd.exe")
              : (environment.SHELL ?? "/bin/sh");
          // The server prepares the login environment at boot. A login shell also applies the
          // user's shell setup; terminals start from the same environment.
          const shellArgs =
            platform === "win32" ? ["/d", "/s", "/c", input.command] : ["-l", "-c", input.command];
          // Agents start monitors, so they get the agents' lower priority on macOS.
          const launch: AgentScopeCommand =
            platform === "linux"
              ? yield* agentScope.wrap({
                  command: shell,
                  args: shellArgs,
                  name: "monitor",
                  threadId: input.threadId,
                  env: { PYTHONUNBUFFERED: "1", ...commandEnvironment },
                })
              : platform === "darwin"
                ? darwinAgentCommand(shell, shellArgs, input.threadId)
                : { command: shell, args: shellArgs };
          const command = ChildProcess.make(launch.command, launch.args, {
            cwd: input.cwd,
            // Python watcher scripts print each line as it happens, not at exit.
            env: { PYTHONUNBUFFERED: "1", ...commandEnvironment },
            extendEnv: true,
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
            forceKillAfter: "1 second",
          });
          const child = yield* restore(
            spawner.spawn(command).pipe(Effect.provideService(Scope.Scope, childScope)),
          ).pipe(
            Effect.onError(() => Scope.close(childScope, Exit.void)),
            Effect.mapError((cause) => new MonitorError({ reason: "spawn", cause })),
          );
          const watcherShell =
            journalPath === undefined ? undefined : yield* identifyGroup(child.pid);
          const stop = yield* Deferred.make<EndReason>();
          const done = yield* Deferred.make<void, MonitorError>();
          let lastEvent = input.resume?.lastEvent;
          const info: MonitorInfo = {
            ...lastEvent,
            monitorId,
            threadId: input.threadId,
            description:
              input.description.length > MAX_DESCRIPTION_LENGTH
                ? `${input.description.slice(0, MAX_DESCRIPTION_LENGTH - 1).trimEnd()}…`
                : input.description,
            startedAt: input.resume?.startedAt ?? (yield* Clock.currentTimeMillis),
            timeoutMs: input.timeoutMs ?? (input.persistent === true ? null : DEFAULT_TIMEOUT_MS),
            persistent: input.persistent ?? false,
            restartable: input.restartable ?? false,
            silenceMs: input.silenceMs ?? null,
          };
          const expectMinutes = input.expectMinutes;
          // Watchers that already wake on all output get one wake per error line.
          const errors = ErrorLoop.makeDetector({
            rewake: input.wakeOn !== undefined,
            saved: input.resume?.errors,
          });
          let silenceReported = input.resume?.silenceReported === true;
          let overdue = input.resume?.overdue === true;
          const errorState = () => {
            const list = errors.snapshot();
            return list.length === 0 ? {} : { errors: list };
          };
          const journalEntry = (
            sequence: number,
            delivered: ReadonlyArray<string>,
          ): MonitorJournalEntry => ({
            monitorId,
            threadId: info.threadId,
            command: input.command,
            description: info.description,
            cwd: input.cwd,
            startedAt: info.startedAt,
            timeoutMs: info.timeoutMs,
            persistent: info.persistent,
            restartable: info.restartable === true,
            silenceMs: info.silenceMs ?? null,
            ...(launch.jobMemory ? { watcherMemory: launch.jobMemory } : {}),
            ...(watcherShell === undefined ? {} : { shell: watcherShell }),
            ...(input.wakeOn === undefined ? {} : { wakeOn: input.wakeOn }),
            ...(info.restartable === true ? receipt : undefined),
            sequence,
            delivered,
            ...(info.restartable ? { pendingMatches: journal.get(monitorId)?.pendingMatches } : {}),
            generation: generations.get(info.threadId) ?? 0,
            ...(expectMinutes === undefined ? {} : { expectMinutes }),
            ...(silenceReported ? { silenceReported } : {}),
            ...(overdue ? { overdue } : {}),
            ...(lastEvent === undefined ? {} : { lastEvent }),
            ...errorState(),
          });
          if (!generations.has(input.threadId)) generations.set(input.threadId, 0);
          const entry: RunningMonitor = {
            info,
            cwd: input.cwd,
            stop,
            done,
            generation: generations.get(input.threadId) ?? 0,
          };
          running.set(monitorId, entry);
          if (receipt !== undefined) {
            requests.set(receipt.requestKey, { fingerprint: receipt.fingerprint, monitorId });
            // Bound restart-local receipts without retaining commands forever.
            if (requests.size > 4096) requests.delete(requests.keys().next().value!);
          }
          recoverable.delete(monitorId);
          yield* publishRoster();
          yield* journalPut(
            journalEntry(input.resume?.sequence ?? 0, input.resume?.delivered ?? []),
          );

          if (input.resume) yield* replayMatches(input.resume);
          const watch = Effect.gen(function* () {
            const outputReady = yield* Queue.dropping<void>(1);
            let sequence = input.resume?.sequence ?? 0;
            // Lines a relaunched command prints again (a grep over a whole log) are not news.
            const replayed = new Map<string, number>();
            for (const hash of input.resume?.delivered ?? []) {
              replayed.set(hash, (replayed.get(hash) ?? 0) + 1);
            }
            const delivered = [...(input.resume?.delivered ?? [])];
            let lastActivity = yield* Clock.currentTimeMillis;
            /** A repeat of a reported line shows life too, but does not end a reported silence. */
            const recordActivity = (now: number, fresh: boolean) => {
              lastActivity = now;
              if (!silenceReported || !fresh) return Effect.void;
              silenceReported = false;
              const saved = journal.get(monitorId);
              return saved === undefined ? Effect.void : journalPut({ ...saved, silenceReported });
            };
            let lines: string[] = [];
            /** How many of `lines` stand before the ones left out. */
            let firstLines = 0;
            let lineCount = 0;
            let textLength = 0;
            let partial = "";
            let truncatedLine = false;
            let stderr = "";
            let stderrPartial = "";
            let output = "";
            let publishedOutput = "";
            let matchedOutput = "";
            let savingOutput = false;
            let lastOutput = info.startedAt;
            let batchStartedAt = info.startedAt;
            let lastFlush = info.startedAt;
            let lastWake = -Infinity;
            let wakeGap = FIRST_WAKE_GAP_MS;
            let windowStart = info.startedAt;
            let windowBytes = 0;
            /** Whether there is output to wake the agent with. */
            const holdsOutput = () =>
              input.wakeOn === undefined ? lineCount > 0 : matchedOutput !== "";
            const emit = (
              summary: string,
              detail: string,
              outcome: OrchestrationV2Notification["outcome"],
              urgent = false,
              outputHashes?: ReadonlyArray<string>,
            ) =>
              Effect.gen(function* () {
                // Taken before saving: another fiber's notice may take the next one meanwhile.
                if (outcome === "updated")
                  lastEvent = yield* progressEvent(info.description, summary, detail);
                const eventSequence = ++sequence;
                // Save unmatched lines with notices, but never get ahead of an
                // unflushed match or a batch whose journal write is in flight.
                const previous = journal.get(monitorId);
                const pendingOutput = savingOutput || holdsOutput();
                const saved = {
                  ...journalEntry(
                    eventSequence,
                    outputHashes ?? (pendingOutput ? (previous?.delivered ?? []) : [...delivered]),
                  ),
                  ...(outputHashes === undefined
                    ? {}
                    : {
                        pendingMatches: recentMatches([
                          ...(previous?.pendingMatches ?? []),
                          { sequence: eventSequence, detail },
                        ]),
                      }),
                  generation: entry.generation,
                  ...(outcome === "cancelled" ? { stopRequested: true } : {}),
                  ...(outcome === "completed" || outcome === "failed"
                    ? { completion: { summary, detail, outcome } }
                    : {}),
                };
                // Keep an exit until delivery acknowledges it. Recovery can reuse its id.
                yield* journalPut(saved);
                if (outcome === "updated") yield* updateProgress(monitorId, lastEvent);
                yield* publishWatcherEvent(saved, summary, detail, outcome, urgent);
              });
            let exited = false;
            const checkErrors = (lines: ReadonlyArray<string>, now: number, stream: string) =>
              Effect.suspend(() => {
                errors.observe(lines, now, stream);
                const loop = exited ? undefined : errors.take(now);
                return loop === undefined
                  ? Effect.void
                  : emit(ErrorLoop.loopSummary(loop), "", "updated", true);
              });
            /** A flood waits in its pipe and never takes the server's time; no command is ended for it. */
            const paced = <E, R>(bytes: number, read: Effect.Effect<void, E, R>) =>
              Effect.gen(function* () {
                const startedAt = yield* Clock.currentTimeNanos;
                yield* read;
                const now = yield* Clock.currentTimeMillis;
                if (sinceMs(windowStart, now) >= 60_000) {
                  windowStart = now;
                  windowBytes = 0;
                }
                windowBytes += bytes;
                if (windowBytes <= FULL_SPEED_BYTES) return;
                const spentMs = Number((yield* Clock.currentTimeNanos) - startedAt) / 1e6;
                yield* Effect.sleep(Math.min(1_000, spentMs * 4));
              });
            let match =
              typeof input.wakeOn === "string"
                ? yield* WakeMatcher.make(input.wakeOn).pipe(
                    Effect.catch(() =>
                      emit(
                        "wakeOn disabled",
                        "Output matching failed. The monitor is still running; output is available in monitor_list and exit always wakes you.",
                        "updated",
                      ).pipe(Effect.as(undefined)),
                    ),
                  )
                : undefined;
            const matchLock = yield* Semaphore.make(1);
            const fingerprint = (line: string, stream: "stdout" | "stderr") =>
              stream === "stdout" ? lineHash(line) : `stderr:${lineHash(line)}`;
            const remember = (hash: string) => {
              delivered.push(hash);
              if (delivered.length > MAX_DELIVERED_HASHES) delivered.shift();
            };
            const matchLines = (lines: ReadonlyArray<string>, stream: "stdout" | "stderr") =>
              Effect.gen(function* () {
                // Unfiltered output is hashed directly by isNewLine.
                if (input.wakeOn === undefined || lines.length === 0) return;
                const matched =
                  match === undefined
                    ? []
                    : yield* match(lines).pipe(Effect.orElseSucceed(() => undefined));
                // Hash only after the asynchronous matcher has made its result
                // available to the same flush as the hashes.
                if (info.restartable) for (const line of lines) remember(fingerprint(line, stream));
                if (matched === undefined) {
                  match = undefined;
                  return yield* emit(
                    "wakeOn disabled",
                    "Output matching failed or took too long. The monitor is still running; output is available in monitor_list and exit always wakes you.",
                    "updated",
                  );
                }
                if (matched.length > 0)
                  matchedOutput = [matchedOutput, ...matched.map(ErrorLoop.lastDrawn)]
                    .filter((line) => line.length > 0)
                    .join("\n")
                    .slice(-MAX_TEXT);
              }).pipe(matchLock.withPermit);
            /** The batched lines as one notification detail; empties the batch. */
            const takeBatch = () => {
              const omitted = lineCount - lines.length;
              if (omitted > 0) lines.splice(firstLines, 0, `[${omitted} lines omitted]`);
              const detail = lines.join("\n");
              lines = [];
              lineCount = 0;
              textLength = 0;
              return detail;
            };
            const flush = Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              lastFlush = now;
              if (output !== publishedOutput) {
                publishedOutput = output;
                running.set(monitorId, {
                  ...entry,
                  info: { ...info, ...lastEvent, output: output.toWellFormed() },
                });
                yield* publishRoster();
              }
              if (
                holdsOutput() &&
                (sinceMs(lastWake, now) < wakeGap || (yield* Queue.size(events)) >= 128)
              ) {
                if (input.wakeOn !== undefined) takeBatch();
                return;
              }
              const batch = takeBatch();
              const detail = input.wakeOn === undefined ? batch : matchedOutput;
              matchedOutput = "";
              if (detail.length === 0) return;
              const hashes = info.restartable ? [...delivered] : undefined;
              savingOutput = true;
              wakeGap =
                sinceMs(lastWake, now) < 4 * wakeGap
                  ? Math.min(
                      input.wakeOn === undefined ? MAX_WAKE_GAP_MS : MAX_PICKED_WAKE_GAP_MS,
                      wakeGap * 2,
                    )
                  : FIRST_WAKE_GAP_MS;
              lastWake = now;
              yield* emit("output", detail, "updated", false, hashes);
            }).pipe(
              // The command's end must not cut a batch that is taken but not delivered yet.
              Effect.uninterruptible,
              Effect.ensuring(
                Effect.sync(() => {
                  savingOutput = false;
                }),
              ),
            );
            const isNewLine = (line: string, stream: "stdout" | "stderr") => {
              if (info.restartable !== true) return true;
              if (input.wakeOn !== undefined && replayed.size === 0) return true;
              // Existing journals store unprefixed stdout hashes.
              const hash = fingerprint(line, stream);
              const prior = replayed.get(hash);
              if (prior !== undefined) {
                if (prior === 1) replayed.delete(hash);
                else replayed.set(hash, prior - 1);
                return false;
              }
              if (input.wakeOn === undefined) remember(hash);
              return true;
            };
            const addLine = (line: string) => {
              const bounded = shownLine(line);
              if (!isNewLine(bounded, "stdout")) return undefined;
              if (lineCount === lines.length)
                firstLines = Math.min(MAX_FIRST_LINES, Math.ceil(lines.length / 2));
              lineCount++;
              const drawn = ErrorLoop.lastDrawn(bounded);
              lines.push(drawn);
              textLength += drawn.length + 1;
              while (lines.length > MAX_LINES || textLength > MAX_TEXT) {
                // The newest line always stays, so a long one takes the place of first lines.
                firstLines = Math.min(firstLines, lines.length - 2);
                textLength -= lines.splice(firstLines, 1)[0]!.length + 1;
              }
              return bounded;
            };
            const stdout = child.stdout.pipe(
              Stream.decodeText(),
              Stream.map(ErrorLoop.withoutZeroBytes),
              Stream.runForEach((chunk) =>
                Effect.gen(function* () {
                  const now = yield* Clock.currentTimeMillis;
                  lastOutput = now;
                  if (lineCount === 0 && matchedOutput === "" && output === publishedOutput)
                    batchStartedAt = now;
                  output = ErrorLoop.redrawn(output + chunk).slice(-MAX_TEXT);
                  const completeLines: string[] = [];
                  /** What the limit cut off a line. A `wakeOn` still sees it. */
                  const cut: string[] = [];
                  for (const part of chunk.split(/(?<=\n)/)) {
                    const complete = part.endsWith("\n");
                    const whole = partial + (complete ? part.slice(0, -1) : part);
                    const redraws = redrawsItself(whole);
                    partial = boundedLine(whole, MAX_TEXT - 32);
                    truncatedLine = !redraws && (truncatedLine || partial.length < whole.length);
                    if (match !== undefined && !redraws && partial.length < whole.length)
                      cut.push(...lineParts(whole.slice(partial.length)).map(shownLine));
                    if (complete) {
                      const line = addLine(`${partial}${truncatedLine ? " [line truncated]" : ""}`);
                      if (line !== undefined) completeLines.push(line);
                      partial = "";
                      truncatedLine = false;
                    }
                  }
                  yield* recordActivity(
                    now,
                    completeLines.length > 0 || (partial !== "" && replayed.size === 0),
                  );
                  yield* matchLines(
                    [...completeLines, ...cut.filter((line) => isNewLine(line, "stdout"))],
                    "stdout",
                  );
                  yield* checkErrors(completeLines, now, "stdout");
                  yield* Queue.offer(outputReady, undefined);
                }).pipe((read) => paced(Buffer.byteLength(chunk), read)),
              ),
            );
            const stderrReader = child.stderr.pipe(
              Stream.decodeText(),
              Stream.map(ErrorLoop.withoutZeroBytes),
              Stream.runForEach((chunk) =>
                Effect.gen(function* () {
                  const now = yield* Clock.currentTimeMillis;
                  if (lineCount === 0 && matchedOutput === "" && output === publishedOutput)
                    batchStartedAt = now;
                  lastOutput = now;
                  output = ErrorLoop.redrawn(output + chunk).slice(-MAX_TEXT);
                  stderr = ErrorLoop.redrawn(stderr + chunk).slice(-4_000);
                  const { complete, partial } = splitLines(stderrPartial + chunk);
                  stderrPartial = partial;
                  const fresh = complete.filter((line) => isNewLine(line, "stderr"));
                  yield* recordActivity(
                    now,
                    fresh.length > 0 || (stderrPartial !== "" && replayed.size === 0),
                  );
                  yield* matchLines(fresh, "stderr");
                  yield* checkErrors(fresh, now, "stderr");
                  yield* Queue.offer(outputReady, undefined);
                }).pipe((read) => paced(Buffer.byteLength(chunk), read)),
              ),
            );
            const stdoutFiber = yield* Effect.forkScoped(stdout);
            const stderrFiber = yield* Effect.forkScoped(stderrReader);
            const flushFiber = yield* Effect.forkScoped(
              Effect.forever(
                Queue.take(outputReady).pipe(
                  Effect.andThen(
                    Effect.gen(function* () {
                      if (output === publishedOutput && lineCount === 0 && matchedOutput === "")
                        return;
                      do {
                        while (true) {
                          const now = yield* Clock.currentTimeMillis;
                          const wait = Math.max(
                            1_000 - sinceMs(lastFlush, now),
                            Math.min(
                              1_000 - sinceMs(lastOutput, now),
                              5_000 - sinceMs(batchStartedAt, now),
                            ),
                          );
                          if (
                            wait <= 0 ||
                            (lineCount >= MAX_LINES && sinceMs(lastFlush, now) >= 1_000)
                          )
                            break;
                          yield* Effect.sleep(wait);
                        }
                        yield* flush;
                        // Held back: the next look also shows newer output in the monitor list.
                      } while (holdsOutput());
                    }),
                  ),
                ),
              ),
            );
            const silenceMs = info.silenceMs ?? null;
            const silenceFiber =
              silenceMs === null
                ? undefined
                : yield* Effect.forkScoped(
                    Effect.forever(
                      Effect.gen(function* () {
                        const lookedAt = yield* Clock.currentTimeMillis;
                        // The clock was set back: the quiet stretch is counted from here.
                        lastActivity = Math.min(lastActivity, lookedAt);
                        const quiet = lookedAt - lastActivity;
                        if (!silenceReported && quiet >= silenceMs) {
                          silenceReported = true;
                          yield* emit(
                            `no output for ${formatQuiet(silenceMs)}`,
                            "It is still running but printed nothing on stdout or stderr; the job may be stuck. This wakes you again after its next output and another quiet stretch.",
                            "updated",
                            true,
                          );
                        }
                        const wait = Math.max(
                          1_000,
                          Math.min(60_000, silenceReported ? silenceMs : silenceMs - quiet),
                        );
                        yield* Effect.sleep(wait);
                        // The computer slept meanwhile, and the command with it: not a quiet stretch.
                        const now = yield* Clock.currentTimeMillis;
                        if (now - lookedAt > wait + 10_000)
                          lastActivity = Math.min(now, lastActivity + now - lookedAt);
                      }),
                    ),
                  );
            const overdueFiber =
              expectMinutes === undefined || overdue
                ? undefined
                : yield* Effect.forkScoped(
                    Effect.gen(function* () {
                      // Relaunches keep startedAt, so the deadline survives a restart.
                      const ranMs = yield* waitForDeadline(
                        info.startedAt,
                        ErrorLoop.overdueAfterMs(expectMinutes),
                      );
                      if (exited || (info.timeoutMs !== null && ranMs >= info.timeoutMs)) return;
                      overdue = true;
                      yield* emit(
                        ErrorLoop.overdueSummary({
                          ranMs,
                          expectMinutes,
                          lastLine: ErrorLoop.lastOutputLine(output),
                        }),
                        "",
                        "updated",
                        true,
                      );
                    }),
                  );
            const stopped = Deferred.await(stop).pipe(Effect.map((reason) => ({ reason })));
            const deadline =
              info.timeoutMs === null
                ? Effect.never
                : waitForDeadline(info.startedAt, info.timeoutMs).pipe(
                    Effect.as({ reason: "timeout" as const }),
                  );
            const result = yield* Effect.raceFirst(
              child.exitCode.pipe(
                Effect.map((code) => ({ code: Number(code) })),
                Effect.catch((error) => Effect.succeed({ error })),
              ),
              Effect.raceFirst(stopped, deadline),
            );
            exited = true;
            yield* Fiber.interrupt(flushFiber);
            if (silenceFiber !== undefined) yield* Fiber.interrupt(silenceFiber);
            if (overdueFiber !== undefined) yield* Fiber.interrupt(overdueFiber);
            const memory =
              launch.jobMemory && !("reason" in result && result.reason === "stopped")
                ? yield* Effect.forkChild(checkMemory(launch.jobMemory), {
                    startImmediately: true,
                  })
                : undefined;
            // Scope release kills the process group, including descendants left holding pipes
            // after their shell exited. The platform spawner escalates to SIGKILL.
            yield* Scope.close(childScope, Exit.void);
            yield* Effect.all([Fiber.await(stdoutFiber), Fiber.await(stderrFiber)]).pipe(
              Effect.timeoutOption("1 second"),
            );
            yield* Fiber.interrupt(stdoutFiber);
            yield* Fiber.interrupt(stderrFiber);
            if (partial.length > 0 || truncatedLine)
              addLine(`${partial}${truncatedLine ? " [line truncated]" : ""}`);
            // Output still batched when the process ends goes out with its end,
            // so a check that prints its answer and exits wakes the agent once.
            const finalOutput =
              input.wakeOn === undefined
                ? takeBatch()
                : output.includes(matchedOutput)
                  ? output
                  : `${matchedOutput}\n${output}`;
            const checked = memory ? yield* Fiber.join(memory) : undefined;
            const termination = (yield* Deferred.isDone(stop))
              ? { reason: yield* Deferred.await(stop) }
              : result;
            // It can be stopped while the check runs; then that is why it ended.
            const loss =
              "reason" in termination && termination.reason === "stopped" ? undefined : checked;
            const signal =
              "error" in termination
                ? /signal: '([^']+)'/.exec(String(termination.error.reason.cause))?.[1]
                : undefined;
            const summary =
              "reason" in termination
                ? termination.reason === "timeout"
                  ? "timed out"
                  : "stopped"
                : "code" in termination
                  ? `exited with code ${termination.code}`
                  : signal !== undefined
                    ? `exited on signal ${signal}`
                    : "process failed";
            yield* emit(
              withMemoryWarning(summary, loss),
              [
                finalOutput,
                input.wakeOn === undefined && stderr.length > 0 ? `Stderr tail:\n${stderr}` : "",
              ]
                .filter((part) => part.length > 0)
                .join("\n"),
              "reason" in termination && termination.reason === "stopped"
                ? "cancelled"
                : loss !== "job" && "code" in termination && termination.code === 0
                  ? "completed"
                  : "failed",
            );
            if ("reason" in termination && termination.reason === "stopped") {
              yield* journalRemove(monitorId);
            }
          }).pipe(
            Effect.scoped,
            Effect.ensuring(
              Effect.gen(function* () {
                yield* Scope.close(childScope, Exit.void);
                running.delete(monitorId);
                yield* publishRoster();
                yield* notifySettled(info.threadId);
                yield* Deferred.succeed(done, undefined);
              }),
            ),
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.void
                : Effect.logWarning("Monitor failed", { monitorId, cause }),
            ),
          );
          yield* Effect.forkIn(watch, serviceScope);
          return { monitorId };
        }),
      ),
    );

  const left = agentScope.left ?? Effect.succeed([]);
  const adopt = (input: Parameters<NonNullable<MonitorService["Service"]["adopt"]>>[0]) =>
    Effect.gen(function* () {
      if (journalUnavailable || stateDir === undefined || journalPath === undefined)
        return yield* new MonitorError({ reason: "storage" });
      const monitorId = `monitor:${yield* crypto
        .randomUUIDv4()
        .pipe(Effect.mapError((cause) => new MonitorError({ reason: "adopt", cause })))}`;
      const job = yield* jobs.adopt({
        directory: pathService.join(stateDir, "jobs", monitorId.replace(":", "-")),
        pid: input.pid,
        startTime: input.startTime,
        output: input.output,
      });
      // If the scope already owns this job across restarts, follow it even while
      // the monitor journal retries a failed save.
      const recorded = (yield* left).find(
        (owner) =>
          owner.threadId === input.threadId &&
          owner.adopting?.some(
            ({ pid, startTime }) => pid === input.pid && startTime === input.startTime,
          ),
      );
      const saved: MonitorJournalEntry = {
        monitorId,
        threadId: input.threadId,
        command: input.command,
        description: input.description.slice(0, MAX_DESCRIPTION_LENGTH),
        cwd: input.cwd,
        startedAt: input.startedAt,
        timeoutMs: null,
        persistent: true,
        restartable: false,
        silenceMs: null,
        sequence: 0,
        delivered: [],
        job: recorded?.jobMemory ? { ...job, memory: recorded.jobMemory } : job,
        generation: generations.get(input.threadId) ?? 0,
        adoptedFrom: input.adoptedFrom,
      };
      yield* journalPut(saved, !recorded).pipe(
        Effect.onError(() => Effect.sync(() => journal.delete(monitorId))),
      );
      recoverable.set(monitorId, saved);
      yield* publishRoster();
      return monitorId;
    }).pipe(lock.withPermit);

  // A killed server may have saved the scope but only some of its jobs. Complete the
  // handoff before restart reconciliation tells the agent which commands stopped.
  for (const owner of yield* left) {
    for (const pending of owner.adopting ?? []) {
      if (
        [...journal.values()].some(
          ({ threadId, job }) =>
            threadId === owner.threadId &&
            job?.pid === pending.pid &&
            job.startTime.endsWith(`:${pending.startTime}`),
        )
      )
        continue;
      yield* adopt({ ...pending, threadId: ThreadId.make(owner.threadId), command: "" }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not finish adopting an agent's command", { error }),
        ),
      );
    }
  }

  // Claim saved receipts under the admission lock. Recovery may already be checking access.
  const requestSavedStop = (saved: MonitorJournalEntry) => {
    if (saved.job === undefined) {
      recoverable.delete(saved.monitorId);
      return false;
    }
    const stopping = { ...saved, stopRequested: true };
    recoverable.set(saved.monitorId, stopping);
    journal.set(saved.monitorId, stopping);
    return true;
  };

  const stop: MonitorService["Service"]["stop"] = (threadId, monitorId) =>
    Effect.gen(function* () {
      const entry = yield* lock.withPermit(
        Effect.gen(function* () {
          const entry = running.get(monitorId);
          const saved = recoverable.get(monitorId);
          if ((entry?.info.threadId ?? saved?.threadId ?? threadId) !== threadId)
            return yield* new MonitorError({ reason: "not-found" });
          if (entry !== undefined) yield* Deferred.succeed(entry.stop, "stopped");
          if (entry === undefined && saved !== undefined) requestSavedStop(saved);
          return entry ?? saved;
        }),
      );
      if (entry === undefined) return false;
      if ("info" in entry) {
        // Kill independently of a follower blocked reading output or saving notifications.
        if (entry.shutdown !== undefined) yield* entry.shutdown;
        yield* Deferred.await(entry.done);
      } else {
        if (entry.job !== undefined) {
          yield* writeJournal;
          yield* jobs.stop(entry.job);
        }
        recoverable.delete(monitorId);
        yield* publishRoster();
        yield* journalRemove(monitorId);
        yield* notifySettled(threadId);
      }
      return true;
    }).pipe(Effect.uninterruptible);
  const stopThread: MonitorService["Service"]["stopThread"] = (threadId) =>
    Effect.gen(function* () {
      // A start holds admission across process spawning. Wait for it to enroll
      // before taking the stop snapshot, or that process can survive user Stop.
      const { stopping, savedJobs } = yield* lock.withPermit(
        Effect.sync(() => {
          generations.set(threadId, (generations.get(threadId) ?? 0) + 1);
          let savedJobs = false;
          for (const saved of recoverable.values()) {
            if (saved.threadId === threadId && requestSavedStop(saved)) savedJobs = true;
          }
          return {
            stopping: [...running.values()].filter((entry) => entry.info.threadId === threadId),
            savedJobs,
          };
        }),
      );
      if (savedJobs) yield* writeJournal;
      yield* Effect.forEach(
        stopping,
        (entry) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(entry.stop, "stopped");
            if (entry.shutdown !== undefined) yield* entry.shutdown;
            yield* Deferred.await(entry.done);
          }).pipe(
            Effect.catch((error) => Effect.logWarning("Could not finish stopping monitor", error)),
          ),
        { concurrency: "unbounded", discard: true },
      );
      // Keep failed stops owned and retry only shutdown on recovery, never adoption.
      const savedMonitors = new Map([...journal, ...recoverable]);
      for (const saved of savedMonitors.values()) {
        if (saved.threadId !== threadId || saved.generation === generations.get(threadId)) continue;
        if (saved.job !== undefined) {
          // A live follower can return its receipt if shutdown failed.
          if (saved.stopRequested !== true) {
            requestSavedStop(saved);
            yield* writeJournal;
          }
          const stopped = yield* jobs.stop(saved.job).pipe(
            Effect.as(true),
            Effect.catch((error) =>
              Effect.logWarning(
                "Could not stop durable job; retaining it for recovery",
                error,
              ).pipe(Effect.as(false)),
            ),
          );
          if (!stopped) continue;
        }
        recoverable.delete(saved.monitorId);
        yield* journalRemove(saved.monitorId);
      }
      // Stop invalidates notices emitted while the processes were shutting down too.
      for (const [key, id] of pending) {
        if (id === threadId) pending.delete(key);
      }
      yield* publishRoster();
      yield* notifySettled(threadId);
    }).pipe(Effect.uninterruptible);
  // A volume or shell can be briefly unavailable after boot. Only retry
  // pre-launch failures of explicitly restartable watchers. Each pass checks
  // access, cancellation, the original deadline and ownership again.
  const relaunchFailures = new WeakMap<object, number>();
  const recoveryRetries = new Set<string>();
  const recover: MonitorService["Service"]["recover"] = (access) =>
    Effect.gen(function* () {
      const savedMonitors = [...recoverable.values()];
      for (const saved of savedMonitors) {
        if (recoveryRetries.has(saved.monitorId)) continue;
        const recoverEntry = Effect.gen(function* () {
          // Stop or a start with the same id may have taken it since.
          if (!recoverable.has(saved.monitorId)) return;
          // Nobody reads its output any more, and the chat is told that it ended or gets it
          // started again.
          if (saved.shell !== undefined) yield* endLeftoverGroup(saved.shell, saved.description);
          const allowed = yield* access(saved.threadId);
          if (allowed === "retry" || recoverable.get(saved.monitorId) !== saved) return;
          const now = yield* Clock.currentTimeMillis;
          const expired = saved.timeoutMs !== null && now >= saved.startedAt + saved.timeoutMs;
          if (saved.job !== undefined) {
            // Adoption never invokes start, even if the PID is gone or the command failed.
            const stopped =
              saved.stopRequested === true ||
              (generations.get(saved.threadId) ?? 0) !== (saved.generation ?? 0);
            // A saved result only has to reach its chat, whatever that chat allows by now.
            if (allowed === "gone" || stopped || (allowed === "denied" && !saved.completion)) {
              yield* jobs.stop(saved.job);
              if (recoverable.get(saved.monitorId) !== saved) return;
              if (allowed === "denied" && !stopped) {
                const completion = {
                  summary: NO_FULL_ACCESS,
                  detail: `Log: ${saved.job.logPath}`,
                  outcome: "failed" as const,
                };
                const terminal = { ...saved, sequence: saved.sequence + 1, completion };
                // Saved until the chat has it, as any other result.
                yield* journalPut(terminal, true);
                recoverable.delete(saved.monitorId);
                yield* publishRoster();
                yield* publishWatcherEvent(
                  terminal,
                  completion.summary,
                  completion.detail,
                  completion.outcome,
                );
                return;
              }
              recoverable.delete(saved.monitorId);
              yield* publishRoster();
              yield* journalRemove(saved.monitorId);
              yield* notifySettled(saved.threadId);
              return;
            }
            yield* lock.withPermit(
              Effect.gen(function* () {
                if (
                  recoverable.get(saved.monitorId) !== saved ||
                  (generations.get(saved.threadId) ?? 0) !== (saved.generation ?? 0)
                )
                  return;
                if (saved.completion === undefined && !saved.job!.adopted)
                  yield* jobs.release(saved.job!);
                yield* followDurable({ ...saved, job: saved.job! });
              }),
            );
            return;
          }
          if (allowed === "gone" || saved.stopRequested === true) {
            recoverable.delete(saved.monitorId);
            yield* publishRoster();
            yield* journalRemove(saved.monitorId);
            yield* notifySettled(saved.threadId);
            return;
          }
          if (saved.completion !== undefined) {
            recoverable.delete(saved.monitorId);
            const { summary, detail, outcome } = saved.completion;
            if (saved.restartable) yield* replayMatches(saved);
            yield* publishWatcherEvent(saved, summary, detail, outcome);
            return;
          }
          if (saved.restartable && allowed === "ok" && !expired) {
            const relaunched = yield* start({
              command: saved.command,
              description: saved.description,
              ...(saved.timeoutMs === null ? {} : { timeoutMs: saved.timeoutMs }),
              persistent: saved.persistent,
              restartable: true,
              ...(saved.silenceMs === null ? {} : { silenceMs: saved.silenceMs }),
              ...(saved.wakeOn === undefined ? {} : { wakeOn: saved.wakeOn }),
              ...(saved.expectMinutes === undefined ? {} : { expectMinutes: saved.expectMinutes }),
              threadId: saved.threadId,
              cwd: saved.cwd,
              requestNamespace: "restart",
              resume: saved,
            }).pipe(
              Effect.as("started" as const),
              Effect.catch((error) => {
                const attempts = (relaunchFailures.get(saved) ?? 0) + 1;
                relaunchFailures.set(saved, attempts);
                const retry =
                  (error.reason === "spawn" || error.reason === "limit") && attempts < 4;
                return Effect.logWarning("Could not relaunch a monitor after restart", {
                  monitorId: saved.monitorId,
                  attempts,
                  retry,
                  reason: error.reason,
                }).pipe(Effect.as(retry ? ("retry" as const) : ("failed" as const)));
              }),
            );
            if (relaunched !== "failed") return;
          }
          const denied = saved.restartable && allowed === "denied";
          const status = expired
            ? "ended: the server restarted, and its time limit passed while it was down"
            : denied
              ? NO_FULL_ACCESS
              : "ended: the server restarted before it reported a result";
          const summary = denied
            ? status
            : withMemoryWarning(status, yield* checkMemory(saved.watcherMemory));
          const detail = expired
            ? "Check the job's state yourself."
            : denied
              ? "Check the job's state yourself."
              : saved.restartable
                ? "Relaunching it failed. Check the job's state and start it again if you still need it."
                : "Check the job's state and start it again if you still need it; restartable:true relaunches a read-only wait by itself.";
          yield* lock.withPermit(
            Effect.gen(function* () {
              if (recoverable.get(saved.monitorId) !== saved) return;
              const terminal = {
                ...saved,
                sequence: saved.sequence + 1,
                completion: { summary, detail, outcome: "failed" as const },
              };
              yield* journalPut(terminal, true);
              recoverable.delete(saved.monitorId);
              yield* publishRoster();
              yield* recordDied(saved);
              if (saved.restartable && allowed === "ok") yield* replayMatches(saved);
              yield* publishWatcherEvent(terminal, summary, detail, "failed");
            }),
          );
        });
        yield* recoverEntry.pipe(
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              yield* Effect.logWarning("Could not recover monitor; retaining it for retry", {
                monitorId: saved.monitorId,
                cause,
              });
              recoveryRetries.add(saved.monitorId);
              yield* recoverEntry.pipe(
                Effect.retry(Schedule.spaced("1 second").pipe(Schedule.upTo({ times: 2 }))),
                Effect.delay("1 second"),
                Effect.catchCause((cause) =>
                  Effect.logWarning("Monitor recovery retries failed", {
                    monitorId: saved.monitorId,
                    cause,
                  }),
                ),
                Effect.ensuring(Effect.sync(() => recoveryRetries.delete(saved.monitorId))),
                Effect.forkIn(serviceScope),
              );
            }),
          ),
        );
      }
    }).pipe(Effect.withSpan("MonitorService.recover"));

  yield* ownership.register("monitor", {
    query: (query) =>
      Effect.suspend(() => {
        // Cleanup can't trust an unreadable journal, but Stop still stops what is known.
        if (unknownJobs && query.pinsOnly === true)
          return Effect.fail(new MonitorError({ reason: "storage" }));
        const resource = (
          monitorId: string,
          threadId: ThreadId,
          cwd: string,
          state: ExecutionResources.ExecutionResource["state"],
          cleanupPin = true,
        ): ExecutionResources.ExecutionResource => ({
          id: monitorId,
          owner: { threadId, taskId: monitorId },
          workspace: { type: "local", cwd },
          state,
          cleanupPin,
          stop: { type: "monitor", monitorId },
        });
        return Effect.succeed([
          ...[...startingCwds.values()].map((entry, index) =>
            resource(`admission:${index}`, entry.threadId, entry.cwd, "admitted"),
          ),
          ...[...recoverable.values()].map((entry) =>
            resource(
              entry.monitorId,
              entry.threadId,
              entry.cwd,
              entry.stopRequested === true ? "stopping" : "recovering",
              entry.completion === undefined,
            ),
          ),
          ...[...running.values()].map((entry) =>
            resource(
              entry.info.monitorId,
              entry.info.threadId,
              entry.cwd,
              "running",
              journal.get(entry.info.monitorId)?.completion === undefined,
            ),
          ),
        ]);
      }),
    stop: (_, request) =>
      Effect.gen(function* () {
        yield* stopThread(request.threadId);
        if (
          [...recoverable.values()].some(
            (entry) => entry.threadId === request.threadId && entry.stopRequested === true,
          )
        ) {
          return yield* new MonitorError({ reason: "stop" });
        }
      }),
  });

  return MonitorService.of({
    start,
    adopt,
    recover,
    stop,
    stopThread,
    listAll: SubscriptionRef.get(roster),
    commandOf: (monitorId) => journal.get(monitorId)?.command,
    list: (threadId) =>
      SubscriptionRef.get(roster).pipe(
        Effect.map((entries) => entries.filter((entry) => entry.threadId === threadId)),
      ),
    stream: (threadId) =>
      SubscriptionRef.changes(roster).pipe(
        Stream.map((entries) => entries.filter((entry) => entry.threadId === threadId)),
        Stream.changesWith(
          (left, right) =>
            left.length === right.length &&
            left.every(
              (entry, index) =>
                entry.monitorId === right[index]?.monitorId &&
                entry.state === right[index]?.state &&
                entry.lastEventAt === right[index]?.lastEventAt &&
                entry.lastEventSummary === right[index]?.lastEventSummary &&
                entry.output === right[index]?.output,
            ),
        ),
      ),
    hasOpenWork,
    ownsCwd: (directory) => {
      const root = pathService.resolve(directory);
      const contains = (cwd: string) => {
        const relative = pathService.relative(root, pathService.resolve(cwd));
        return (
          relative === "" ||
          (relative !== ".." &&
            !relative.startsWith(`..${pathService.sep}`) &&
            !pathService.isAbsolute(relative))
        );
      };
      return (
        [...startingCwds.values()].some((entry) => contains(entry.cwd)) ||
        [...running.values()].some((entry) => contains(entry.cwd)) ||
        [...recoverable.values()].some(
          (entry) =>
            entry.job !== undefined && entry.completion === undefined && contains(entry.cwd),
        )
      );
    },
    acknowledge: (event) =>
      Effect.gen(function* () {
        const sequences = new Set(event.sequences ?? [event.sequence]);
        let removed = false;
        for (const sequence of sequences)
          if (pending.delete(eventKey({ monitorId: event.monitorId, sequence }))) removed = true;
        if (!removed) return;
        const saved = journal.get(event.monitorId);
        if (saved?.completion !== undefined && saved.sequence === event.sequence) {
          if (saved.job !== undefined) {
            const now = yield* Clock.currentTimeMillis;
            yield* Effect.tryPromise(() => markJobLogDelivered(saved.job!.logPath, now)).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("Could not record delivered job log retention", { cause }),
              ),
            );
          }
          yield* journalRemove(event.monitorId);
        } else if (saved?.pendingMatches?.some((match) => sequences.has(match.sequence))) {
          journal.set(event.monitorId, {
            ...saved,
            pendingMatches: saved.pendingMatches.filter((match) => !sequences.has(match.sequence)),
          });
          yield* writeJournal;
        }
        yield* notifySettled(event.threadId);
      }),
    settled: Stream.fromPubSub(settled),
    events: Stream.fromQueue(events),
    canDeliver: (event) => event.generation === (generations.get(event.threadId) ?? 0),
  });
});

export const layerWithJobs = Layer.effect(MonitorService, make).pipe(
  Layer.provideMerge(ExecutionResources.layer),
);
export const layer = layerWithJobs.pipe(Layer.provide(DurableJobProcess.layer));
