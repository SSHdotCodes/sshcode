// @effect-diagnostics nodeBuiltinImport:off -- detached sessions and file descriptors must outlive the server scope.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeUtil from "node:util";

import { MonitorError } from "@t3tools/contracts";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";
import { AgentScope, JobMemory } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { CHAT_ID_ENV, darwinAgentCommand } from "../process/agentScope.ts";
import { linuxGroupStartTime, linuxGroupWorkers } from "../process/processGroup.ts";
import * as ErrorLoop from "./ErrorLoop.ts";

/** Bytes of `buffer[0, length)` up to the last complete UTF-8 character. */
export function completeUtf8Length(buffer: Uint8Array, length: number): number {
  let start = length;
  // Walk back over continuation bytes (10xxxxxx) to the last character's lead byte.
  while (start > 0 && length - start < 4 && (buffer[start - 1]! & 0xc0) === 0x80) start--;
  if (start === 0) return length;
  const lead = buffer[start - 1]!;
  const size = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  // A plain byte, or a lead whose sequence is all here, ends on a whole character.
  return size === 1 || length - (start - 1) >= size ? length : start - 1;
}

/** The text of `bytes`, less the rest of a character that a cut left at their start (10xxxxxx). */
function textAfterCut(bytes: Buffer): string {
  let start = 0;
  while (start < 3 && (bytes[start]! & 0xc0) === 0x80) start++;
  return ErrorLoop.withoutZeroBytes(bytes.toString("utf8", start));
}

export const DurableJob = Schema.Struct({
  pid: Schema.Int.check(Schema.isGreaterThan(1)),
  startTime: Schema.String,
  logPath: Schema.String,
  exitPath: Schema.String,
  gatePath: Schema.String,
  offset: Schema.Number,
  partial: Schema.String,
  /** A command its agent started itself. Nobody saved its exit code. */
  adopted: Schema.optional(Schema.Boolean),
  memory: Schema.optionalKey(JobMemory),
});
export type DurableJob = typeof DurableJob.Type;

export class DurableJobProcess extends Context.Service<
  DurableJobProcess,
  {
    readonly start: (input: {
      readonly directory: string;
      readonly command: string;
      readonly cwd: string;
    }) => Effect.Effect<DurableJob, MonitorError>;
    /** Takes on a command that already runs in its own group and writes to `output`. */
    readonly adopt: (input: {
      readonly directory: string;
      readonly pid: number;
      readonly startTime: number;
      readonly output: string;
    }) => Effect.Effect<DurableJob, MonitorError>;
    readonly release: (job: DurableJob) => Effect.Effect<void, MonitorError>;
    readonly alive: (job: DurableJob) => Effect.Effect<boolean, MonitorError>;
    readonly read: (job: DurableJob) => Effect.Effect<
      {
        readonly output: string;
        readonly offset: number;
        readonly end: boolean;
        readonly exitCode: number | undefined;
      },
      MonitorError
    >;
    readonly tail: (job: DurableJob) => Effect.Effect<string, MonitorError>;
    readonly stop: (job: DurableJob) => Effect.Effect<void, MonitorError>;
  }
>()("t3/monitors/DurableJobProcess") {}

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

export type DurableJobIdentityProbe =
  | { readonly status: "matched"; readonly startTime: string }
  | { readonly status: "transient" }
  | { readonly status: "missing" };

export function parseDarwinDurableJobIdentity(
  output: string,
  pid: number,
  gatePath: string,
): DurableJobIdentityProbe {
  // Start time alone has one-second precision. The supervisor's argv also
  // carries the private per-job gate path, including for existing journals.
  const match = /^\s*(\d+)\s+(\S+)\s+(\S+ \S+ +\d+ \d\d:\d\d:\d\d \d{4})\s+([\s\S]+)$/.exec(output);
  if (match === null || Number(match[1]) !== pid || match[2]!.startsWith("Z")) {
    return { status: "missing" };
  }
  const command = match[4]!;
  if (command.includes(` t3-durable-job ${gatePath} `)) {
    return { status: "matched", startTime: match[3]! };
  }
  // On macOS, `ps -o command=` prints `(comm)` when KERN_PROCARGS2 is transiently
  // unavailable while `nice` is exec'ing `/bin/sh`.
  if (/^\([^)]+\)$/.test(command.trim())) {
    return { status: "transient" };
  }
  return { status: "missing" };
}

export function darwinDurableJobStartTime(output: string, pid: number, gatePath: string) {
  const parsed = parseDarwinDurableJobIdentity(output, pid, gatePath);
  return parsed.status === "matched" ? parsed.startTime : undefined;
}

const SPAWN_IDENTITY_MAX_ATTEMPTS = 80;
const SPAWN_IDENTITY_RETRY_DELAY = "25 millis";

export const resolveSpawnStartTime = <E>(
  probe: Effect.Effect<DurableJobIdentityProbe, E>,
  killOrphan: Effect.Effect<void>,
  options?: {
    readonly maxAttempts?: number;
    readonly retryDelay?: Duration.Input;
  },
): Effect.Effect<string, E | MonitorError> => {
  const maxAttempts = options?.maxAttempts ?? SPAWN_IDENTITY_MAX_ATTEMPTS;
  const retryDelay = options?.retryDelay ?? SPAWN_IDENTITY_RETRY_DELAY;
  return Effect.gen(function* () {
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const result = yield* probe;
      if (result.status === "matched") return result.startTime;
      if (result.status === "missing") {
        return yield* new MonitorError({ reason: "spawn" });
      }
      if (attempt + 1 < maxAttempts) {
        yield* Effect.sleep(retryDelay);
      }
    }
    return yield* new MonitorError({ reason: "spawn" });
  }).pipe(Effect.onError(() => killOrphan));
};

const io = <A>(reason: "spawn" | "read" | "stop" | "adopt", run: () => Promise<A>) => {
  const effect = Effect.tryPromise({
    try: run,
    catch: (cause) => new MonitorError({ reason, cause }),
  });
  return reason === "spawn"
    ? effect
    : effect.pipe(
        Effect.timeoutOrElse({
          duration: "15 seconds",
          orElse: () => Effect.fail(new MonitorError({ reason })),
        }),
      );
};

const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  // The login environment, without what configures this server: its data folder, port and tokens.
  const environment: NodeJS.ProcessEnv = {
    ...(yield* mergeProviderInstanceEnvironment(undefined, yield* HostProcess.Environment)),
    PYTHONUNBUFFERED: "1",
  };
  // A durable shell must never look like a leftover provider session.
  delete environment[CHAT_ID_ENV];
  delete environment.T3CODE_RESTART_JOBS;
  const agentScope = yield* AgentScope;
  const probeIdentity = (
    pid: number,
    gatePath: string,
    operation: "spawn" | "read",
  ): Effect.Effect<DurableJobIdentityProbe, MonitorError> =>
    io(operation, async () => {
      if (platform === "linux") {
        const startTime = await linuxGroupStartTime(pid);
        return startTime === undefined
          ? ({ status: "missing" } as const)
          : ({ status: "matched", startTime } as const);
      }
      const result = await execFile(
        "/bin/ps",
        ["-ww", "-p", String(pid), "-o", "pgid=,stat=,lstart=,command="],
        {
          timeout: 10_000,
          env: { ...environment, TZ: "UTC", LC_ALL: "C" },
        },
      ).catch((error: unknown) => {
        if (error instanceof Error && "code" in error && error.code === 1) return { stdout: "" };
        throw error;
      });
      return parseDarwinDurableJobIdentity(result.stdout, pid, gatePath);
    });
  const alive = (job: DurableJob) =>
    probeIdentity(job.pid, job.gatePath, "read").pipe(
      Effect.map((result) => result.status === "matched" && result.startTime === job.startTime),
    );
  const stop = (job: DurableJob) =>
    Effect.gen(function* () {
      if (!(yield* alive(job))) return;
      const workers =
        job.adopted && platform === "linux"
          ? yield* io("stop", () => linuxGroupWorkers(job.pid))
          : undefined;
      if (workers && !(yield* alive(job))) return;
      const groupAlive = Effect.gen(function* () {
        if (yield* alive(job)) return true;
        if (!workers?.size) return false;
        return yield* io("stop", async () => {
          for (const [pid, started] of workers) {
            if ((await linuxGroupStartTime(pid, job.pid)) === started) return true;
            workers.delete(pid);
          }
          return false;
        });
      });
      const signal = (signal: NodeJS.Signals) =>
        io("stop", async () => {
          try {
            signalProcessGroup(job.pid, signal);
          } catch (error) {
            if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
          }
        });
      yield* signal("SIGTERM");
      yield* Effect.gen(function* () {
        while (yield* groupAlive) {
          const exited = yield* io("stop", async () => {
            const receipt = await NodeFSP.readFile(job.exitPath, "utf8").catch((error: unknown) => {
              if (error instanceof Error && "code" in error && error.code === "ENOENT") return "";
              throw error;
            });
            return /^\d+\s*$/.test(receipt);
          });
          if (exited) return;
          yield* Effect.sleep("100 millis");
        }
      }).pipe(Effect.timeoutOption("10 seconds"));
      // Recheck the supervisor or a surviving worker before reaping the group.
      if (yield* groupAlive) yield* signal("SIGKILL");
      yield* Effect.gen(function* () {
        while (yield* groupAlive) yield* Effect.sleep("20 millis");
      }).pipe(
        Effect.timeoutOrElse({
          duration: "1 second",
          orElse: () => Effect.fail(new MonitorError({ reason: "stop" })),
        }),
      );
    }).pipe(Effect.mapError((cause) => new MonitorError({ reason: "stop", cause })));
  return DurableJobProcess.of({
    start: (input) =>
      Effect.gen(function* () {
        if (platform !== "darwin" && platform !== "linux")
          return yield* new MonitorError({ reason: "unsupported" });
        const logPath = `${input.directory}/output.log`;
        const exitPath = `${input.directory}/exit`;
        const gatePath = `${input.directory}/start`;
        const shell = environment.SHELL ?? "/bin/sh";
        const write = 'printf "%s\\n" "$code" > "$receipt.partial"';
        const publish = 'mv "$receipt.partial" "$receipt"';
        // The leader waits for the journal before starting work, and stays alive after exit
        // until adoption reaps the group. Its identity thus also protects descendant cleanup.
        const script = [
          'trap "" HUP',
          "stopping=0; trap 'stopping=1' TERM",
          "gate=$1; receipt=$2; shift 2",
          'attempt=0; while [ ! -f "$gate" ] && [ "$stopping" -eq 0 ]; do attempt=$((attempt+1)); [ "$attempt" -ge 600 ] && exit 125; sleep 1; done',
          'if [ "$stopping" -eq 1 ]; then code=143; else "$@"; code=$?; fi',
          // Only this shell knows the exit status when storage fails. Never repeat "$@".
          // A deleted job folder comes back for it. Without the folder above, no server will look.
          [
            "folder=${receipt%/*}",
            `until ${write} && ${publish}; do`,
            '[ -d "$folder" ] || mkdir -m 700 "$folder"',
            '[ -d "${folder%/*}" ] || exit "$code"',
            "sleep 2",
            "done 2>/dev/null",
          ].join("\n"),
          "while :; do sleep 3600; done 2>/dev/null",
        ].join("\n");
        const args = [
          "-c",
          script,
          "t3-durable-job",
          gatePath,
          exitPath,
          shell,
          "-l",
          "-c",
          input.command,
        ];
        const launch =
          platform === "linux"
            ? yield* agentScope.wrap({
                command: "/bin/sh",
                args,
                name: "job",
                env: environment,
                survivesRestart: true,
              })
            : darwinAgentCommand("/bin/sh", args);
        yield* io("spawn", () => NodeFSP.mkdir(input.directory, { recursive: true, mode: 0o700 }));
        const child = yield* io("spawn", async () => {
          const log = await NodeFSP.open(logPath, "a", 0o600);
          try {
            const spawned = NodeChildProcess.spawn(launch.command, [...launch.args], {
              cwd: input.cwd,
              env: environment,
              detached: true,
              stdio: ["ignore", log.fd, log.fd],
            });
            await new Promise<void>((resolve, reject) => {
              spawned.once("error", reject);
              spawned.once("spawn", resolve);
            });
            spawned.unref();
            return spawned;
          } finally {
            await log.close();
          }
        });
        const pid = child.pid!;
        const startTime = yield* resolveSpawnStartTime(
          probeIdentity(pid, gatePath, "spawn"),
          io("stop", async () => {
            signalProcessGroup(pid, "SIGKILL");
          }).pipe(Effect.ignoreCause),
        );
        return {
          pid,
          startTime,
          logPath,
          exitPath,
          gatePath,
          offset: 0,
          partial: "",
          ...("jobMemory" in launch && launch.jobMemory ? { memory: launch.jobMemory } : {}),
        };
      }),
    adopt: ({ directory, pid, startTime, output }) =>
      Effect.gen(function* () {
        const group = yield* probeIdentity(pid, "", "read");
        // Linux group identities include the boot id and field 22 of /proc/<pid>/stat.
        // A pid may already belong to a different group since the agent scope was read.
        if (group.status !== "matched" || !group.startTime.endsWith(`:${startTime}`))
          return yield* new MonitorError({ reason: "adopt" });
        const own = `${directory}/output.log`;
        return yield* io("adopt", async () => {
          // Keep the existing log if its disk cannot share a link or ours is full.
          const logPath = await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 })
            .then(() => NodeFSP.link(output, own))
            .then(
              () => own,
              () => output,
            );
          // The provider can unlink its file during a crash. Follow the verified group
          // anyway, without ever reading a future task that reuses the old path.
          const log = await NodeFSP.stat(logPath).catch((error: unknown) => {
            if (error instanceof Error && "code" in error && error.code === "ENOENT")
              return undefined;
            throw error;
          });
          return {
            pid,
            startTime: group.startTime,
            logPath: log ? logPath : own,
            exitPath: `${directory}/exit`,
            gatePath: `${directory}/start`,
            // The agent has seen what is there already.
            offset: log?.size ?? 0,
            partial: "",
            adopted: true,
          };
        });
      }),
    release: (job) => io("adopt", () => NodeFSP.writeFile(job.gatePath, "", { mode: 0o600 })),
    alive,
    stop,
    read: (job) =>
      io("read", async () => {
        const receipt = await NodeFSP.readFile(job.exitPath, "utf8").catch((error: unknown) => {
          if (error instanceof Error && "code" in error && error.code === "ENOENT") return "";
          throw error;
        });
        const log = await NodeFSP.open(job.logPath, "r").catch((error: unknown) => {
          if (error instanceof Error && "code" in error && error.code === "ENOENT")
            return undefined;
          throw error;
        });
        if (log === undefined)
          return {
            output: "",
            offset: job.offset,
            end: true,
            exitCode: /^\d+\s*$/.test(receipt) ? Number(receipt.trim()) : undefined,
          };
        try {
          // A log somebody emptied, to free the disk or start afresh, goes on from its start.
          const emptied = (await log.stat()).size < job.offset;
          const start = emptied ? 0 : job.offset;
          const buffer = Buffer.alloc(65_536);
          const { bytesRead } = await log.read(buffer, 0, buffer.length, start);
          const exitCode = /^\d+\s*$/.test(receipt) ? Number(receipt.trim()) : undefined;
          // Do not split a UTF-8 character between persisted offsets, on a full
          // read or a short one (a writer may be mid-character). After the job
          // exited nothing more comes, so the last read keeps every byte.
          const finished = exitCode !== undefined && bytesRead < buffer.length;
          const length = finished ? bytesRead : completeUtf8Length(buffer, bytesRead);
          const output = ErrorLoop.withoutZeroBytes(buffer.toString("utf8", 0, length));
          return {
            // The new line ends what `partial` holds from before.
            output: emptied ? `\n${output}` : output,
            offset: start + length,
            end: bytesRead < buffer.length,
            exitCode,
          };
        } finally {
          await log.close();
        }
      }),
    tail: (job) =>
      io("read", async () => {
        const log = await NodeFSP.open(job.logPath, "r").catch((error: unknown) => {
          if (error instanceof Error && "code" in error && error.code === "ENOENT")
            return undefined;
          throw error;
        });
        if (log === undefined) return "";
        try {
          const size = (await log.stat()).size;
          // More than is told: the states of one progress bar can fill it many times over.
          const buffer = Buffer.alloc(Math.min(size, 65_536));
          const { bytesRead } = await log.read(
            buffer,
            0,
            buffer.length,
            Math.max(0, size - buffer.length),
          );
          const output = ErrorLoop.redrawn(textAfterCut(buffer.subarray(0, bytesRead)));
          return textAfterCut(Buffer.from(output).subarray(-1_500))
            .split("\n")
            .slice(-15)
            .join("\n");
        } finally {
          await log.close();
        }
      }),
  });
});

export const layer = Layer.effect(DurableJobProcess, make);
