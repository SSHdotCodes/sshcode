// @effect-diagnostics nodeBuiltinImport:off - Reads and signals processes by pid.
/** Programs a server started that go on when it is killed, and how the next server ends them. */
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeUtil from "node:util";

import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

/** A program started as the leader of its own process group, and when it started. */
export const ProcessGroup = Schema.Struct({ pid: Schema.Number, startTime: Schema.String });
export type ProcessGroup = typeof ProcessGroup.Type;

/** When this member of a process group started, across reboots. Defaults to its leader. */
export const linuxGroupStartTime = async (pid: number, group = pid) => {
  const stat = await NodeFSP.readFile(`/proc/${pid}/stat`, "utf8").catch((error: unknown) => {
    // The process can disappear either before opening stat or during the read.
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ESRCH")
    )
      return "";
    throw error;
  });
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const boot = await NodeFSP.readFile("/proc/sys/kernel/random/boot_id", "utf8");
  return fields[0] === "Z" || Number(fields[2]) !== group || fields[19] === undefined
    ? undefined
    : `${boot.trim()}:${fields[19]}`;
};

/** A shell can die on TERM before a worker in its group. Remember those workers
 * while the leader still proves which group we own, so escalation stays safe. */
export async function linuxGroupWorkers(group: number) {
  const workers = new Map<number, string>();
  const parents = new Set([group]);
  for (const parent of parents) {
    const children = await NodeFSP.readFile(
      `/proc/${parent}/task/${parent}/children`,
      "utf8",
    ).catch(() => "");
    for (const child of children.trim().split(/\s+/u)) {
      const pid = Number(child);
      if (pid <= 1 || parents.has(pid)) continue;
      const started = await linuxGroupStartTime(pid, group).catch(() => undefined);
      if (!started) continue;
      workers.set(pid, started);
      parents.add(pid);
    }
  }
  return workers;
}

const darwinGroupStartTime = async (pid: number) => {
  const { stdout } = await execFile("/bin/ps", ["-p", String(pid), "-o", "pgid=,lstart="], {
    timeout: 2_000,
    env: { TZ: "UTC", LC_ALL: "C" },
  });
  const match = /^\s*(\d+)\s+(\S.*?)\s*$/.exec(stdout);
  return match !== null && Number(match[1]) === pid ? match[2] : undefined;
};

/**
 * Tells the group `pid` leads from any other that gets the same pid later. Undefined when it is
 * gone, or cannot be told on this system.
 */
export const identifyGroup = Effect.fn("processGroup.identify")(function* (pid: number) {
  const platform = yield* HostProcess.Platform;
  const read =
    platform === "linux"
      ? linuxGroupStartTime
      : platform === "darwin"
        ? darwinGroupStartTime
        : undefined;
  // Never process 1: ending its group would be `kill(-1)`, every process of this user.
  if (read === undefined || pid <= 1) return undefined;
  const startTime = yield* Effect.tryPromise(() => read(pid)).pipe(
    Effect.orElseSucceed(() => undefined),
  );
  return startTime === undefined ? undefined : ({ pid, startTime } satisfies ProcessGroup);
});

const signalGroup = (pid: number, signal: NodeJS.Signals) => {
  try {
    signalProcessGroup(pid, signal);
  } catch {
    // Every process of the group has ended.
  }
};

/** The groups led by a program whose command line `matches`, whoever started it. */
export const groupsRunning = Effect.fn("processGroup.running")(function* (
  matches: (command: string) => boolean,
) {
  const { stdout } = yield* Effect.tryPromise(() =>
    execFile("/bin/ps", ["-axww", "-o", "pid=,command="], {
      timeout: 5_000,
      maxBuffer: 32 * 1024 * 1024,
    }),
  );
  const pids = stdout.split("\n").flatMap((line) => {
    const [, pid, command] = /^\s*(\d+)\s+(.*)$/.exec(line) ?? [];
    return command !== undefined && matches(command.trimEnd()) ? [Number(pid)] : [];
  });
  const groups = yield* Effect.forEach(pids, identifyGroup, { concurrency: 4 });
  return groups.filter((group) => group !== undefined);
});

/** Ends a program that a killed server left running. Does nothing once it has ended. */
export const endLeftoverGroup = Effect.fn("processGroup.endLeftover")(function* (
  group: ProcessGroup,
  program: string,
) {
  const alive = identifyGroup(group.pid).pipe(
    Effect.map((now) => now?.startTime === group.startTime),
  );
  if (!(yield* alive)) return;
  yield* Effect.logWarning("Stopping a program left by a previous server", {
    program,
    pid: group.pid,
  });
  signalGroup(group.pid, "SIGTERM");
  for (let attempt = 0; attempt < 10 && (yield* alive); attempt += 1)
    yield* Effect.sleep("100 millis");
  signalGroup(group.pid, "SIGKILL");
});
