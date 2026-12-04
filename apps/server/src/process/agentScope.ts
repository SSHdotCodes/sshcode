// @effect-diagnostics nodeBuiltinImport:off -- unit names and RAM size come from the host.
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";

import {
  AgentScope,
  agentScopeCommand,
  type AgentScopeShape,
  type AgentSystemdScope,
} from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";

/**
 * Agents and terminals share this slice. It sits in app.slice next to the
 * server's own unit, so the server's CPUWeight and IOWeight compete with the
 * agents directly.
 */
const AGENT_SLICE = "app-t3code-agents.slice";

/**
 * The child slice for one server's agents, named after its state directory.
 * Only one server uses a state directory at a time, so an agent in this slice
 * when the server starts was left by an earlier server on the same state,
 * for example one the launcher killed during an update. Other servers on the
 * machine, such as dev servers, have their own slice.
 */
export function ownedAgentSlice(stateDir: string): string {
  const hash = NodeCrypto.createHash("sha256").update(stateDir).digest("hex").slice(0, 12);
  return `app-t3code-agents-${hash}.slice`;
}

const GiB = 1024 ** 3;

/**
 * Memory limits for the agents slice. Agents together leave about 6 GB free
 * before they are throttled and 4 GB before the kernel kills one, so the
 * server, sshd, and tailscaled keep working. Small machines still give agents
 * at least half of RAM before throttling and three quarters before a kill.
 * Without swap, MemoryHigh stalls every agent for hours and never reaches the kill.
 */
export function agentSliceMemoryLimits(totalBytes: number, hasSwap: boolean) {
  return {
    high: hasSwap ? Math.max(totalBytes - 6 * GiB, Math.floor(totalBytes / 2)) : "infinity",
    max: Math.max(totalBytes - 4 * GiB, Math.floor(totalBytes * 0.75)),
  };
}

export interface ScopeState {
  readonly loadState: string;
  readonly activeState: string;
  readonly result: string;
  /** `oom_kill` from the scope's memory.events, while its cgroup exists. */
  readonly oomKills: number | undefined;
  /** `populated` from the scope's cgroup.events, while its cgroup exists. */
  readonly populated: boolean | undefined;
}

export function classifyScope(state: ScopeState): "oom-killed" | "gone" | "running" | "stopping" {
  if (state.result === "oom-kill") return "oom-killed";
  if (
    state.loadState !== "loaded" ||
    state.activeState === "inactive" ||
    state.activeState === "failed"
  ) {
    return "gone";
  }
  if (state.activeState === "deactivating" || state.populated === false) {
    return "stopping";
  }
  return "running";
}

function parseKeyValues(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of text.split("\n")) {
    const index = line.indexOf("=");
    if (index > 0) values.set(line.slice(0, index), line.slice(index + 1).trim());
  }
  return values;
}

function parseCgroupCounter(text: string, key: string): number | undefined {
  const match = new RegExp(`^${key} (\\d+)$`, "m").exec(text);
  return match === null ? undefined : Number(match[1]);
}

// A stop sends SIGTERM, then SIGKILL after this long. systemd's 90 s default
// would outlast the wait for a previous server's agents below.
const STOP_TIMEOUT_OPTION = "--property=TimeoutStopSec=10s";
const STOPPING_POLL_INTERVAL = "100 millis";
const STOPPING_POLL_ATTEMPTS = 20;
// A stopping scope can wait out its TimeoutStopSec for a stuck process.
const CLEAR_FAILED_INTERVAL = "1 second";
const CLEAR_FAILED_ATTEMPTS = 120;
const MAX_TRACKED_THREADS = 500;

/**
 * macOS has no cgroups to put agents in. Agents start through taskpolicy with
 * their QoS clamped to utility instead, and every process they start inherits
 * the clamp, detached ones included. A busy build or eval then waits for the
 * window and the server instead of making them stutter. Utility still runs on
 * the performance cores; a background clamp would keep agents on the
 * efficiency cores, about three times slower. Terminals belong to the user and
 * keep normal priority.
 */
export const DARWIN_TASKPOLICY = "/usr/sbin/taskpolicy";

/**
 * Carries the chat's id to the agent and everything it starts, so the server
 * can tell which chat a busy process belongs to (see busyChats.ts).
 */
export const CHAT_ID_ENV = "T3CODE_THREAD_ID";
export const CODEX_APP_SERVER_ENV = "T3CODE_CODEX_APP_SERVER";

export function darwinAgentCommand(
  command: string,
  args: ReadonlyArray<string>,
  threadId?: string | undefined,
) {
  // `env` would read a command containing "=" as another variable.
  const marker =
    threadId === undefined || command.includes("=")
      ? []
      : ["/usr/bin/env", `${CHAT_ID_ENV}=${threadId}`];
  return { command: DARWIN_TASKPOLICY, args: ["-c", "utility", ...marker, command, ...args] };
}

/** One line of `ps -E -o pid=,ppid=,pgid=,command=`: argv, then the environment. */
export interface DarwinProcessLine {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
  readonly words: ReadonlyArray<string>;
}

export const DARWIN_PROCESS_LIST_ARGS = ["-E", "-ww", "-x", "-o", "pid=,ppid=,pgid=,command="];

export function parseDarwinProcessList(stdout: string): DarwinProcessLine[] {
  return stdout.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (match === null) return [];
    return [
      {
        pid: Number(match[1]),
        ppid: Number(match[2]),
        pgid: Number(match[3]),
        words: match[4]!.split(/\s+/),
      },
    ];
  });
}

/**
 * An agent a previous server started and left running: launchd adopted it, it carries a
 * server marker or chat id, and it is the agent itself (Claude Code over the SDK's stream-json, or Codex's
 * app-server), never a job the agent started, which carries the same chat id.
 */
export function isLeftoverDarwinAgent(process: DarwinProcessLine): boolean {
  if (process.ppid !== 1) return false;
  const hasChatId = process.words.some((word) => word.startsWith(`${CHAT_ID_ENV}=`));
  const [argv0 = "", ...rest] = process.words;
  const binary = argv0.slice(argv0.lastIndexOf("/") + 1);
  if (binary === "claude" && hasChatId) {
    const format = rest.indexOf("--input-format");
    return (
      (format !== -1 && rest[format + 1] === "stream-json") ||
      rest.includes("--input-format=stream-json")
    );
  }
  return (
    binary === "codex" &&
    rest[0] === "app-server" &&
    (hasChatId || rest.includes(`${CODEX_APP_SERVER_ENV}=1`))
  );
}

const LEFTOVER_STOP_POLL_INTERVAL = "100 millis";
const LEFTOVER_STOP_POLL_ATTEMPTS = 50;

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const sendSignal = (pid: number, signal: NodeJS.Signals) => {
  try {
    process.kill(pid, signal);
  } catch {
    // It already exited.
  }
};

/** SIGTERM, SIGKILL after 5 s, then its process group, as when its own server sees it exit. */
const stopLeftoverDarwinAgent = (leftover: DarwinProcessLine) =>
  Effect.gen(function* () {
    sendSignal(leftover.pid, "SIGTERM");
    for (let attempt = 0; attempt < LEFTOVER_STOP_POLL_ATTEMPTS; attempt += 1) {
      if (!isAlive(leftover.pid)) break;
      yield* Effect.sleep(LEFTOVER_STOP_POLL_INTERVAL);
    }
    if (isAlive(leftover.pid)) sendSignal(leftover.pid, "SIGKILL");
    if (leftover.pgid === leftover.pid) {
      try {
        signalProcessGroup(leftover.pid, "SIGKILL");
      } catch {
        // The group is already empty.
      }
    }
  });

const makeDarwin = Effect.gen(function* () {
  const fallback = AgentScope.defaultValue();
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hostEnvironment = yield* HostProcess.Environment;
  const runner = yield* ProcessRunner.ProcessRunner;
  const available = yield* fileSystem
    .exists(DARWIN_TASKPOLICY)
    .pipe(Effect.orElseSucceed(() => false));
  if (!available) return fallback;

  // Claude starts in its own session, so it outlives a server that quits or crashes, and
  // its background waiters keep waking it. The restarted server resumes the same chat, and
  // two copies would act on it at once. Stop the old ones before the first agent starts.
  const stopLeftoverAgents = yield* Effect.cached(
    Effect.gen(function* () {
      const listed = yield* runner
        .run({ command: "/bin/ps", args: DARWIN_PROCESS_LIST_ARGS, timeout: "10 seconds" })
        .pipe(Effect.option);
      if (listed._tag === "None" || listed.value.code !== 0) return;
      const leftovers = parseDarwinProcessList(listed.value.stdout).filter(isLeftoverDarwinAgent);
      if (leftovers.length === 0) return;
      yield* Effect.logWarning("Stopping agents left by a previous server", {
        pids: leftovers.map((leftover) => leftover.pid),
      });
      yield* Effect.forEach(leftovers, stopLeftoverDarwinAgent, {
        concurrency: "unbounded",
        discard: true,
      });
    }),
  );

  const shape: AgentScopeShape = {
    ...fallback,
    wrap: Effect.fn("AgentScope.wrap")(function* ({ command, args, name, threadId, env }) {
      if (name === "terminal") return { command, args };
      yield* stopLeftoverAgents;
      const resolved = yield* resolveCommandPath(command, { env: env ?? hostEnvironment }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.provideService(HostProcess.Platform, "darwin"),
      );
      // Leave unresolved commands alone so the spawn reports the missing binary.
      if (resolved === null) return { command, args };
      return darwinAgentCommand(resolved, args, threadId);
    }),
  };
  return shape;
});

export const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  if (platform === "darwin") return yield* makeDarwin;
  if (platform !== "linux") return AgentScope.defaultValue();

  const runner = yield* ProcessRunner.ProcessRunner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hostEnvironment = yield* HostProcess.Environment;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const ownedSlice = ownedAgentSlice(stateDir);
  const layerScope = yield* Effect.scope;

  const resolve = (command: string, env: NodeJS.ProcessEnv) =>
    resolveCommandPath(command, { env }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HostProcess.Platform, platform),
    );

  // Termux can have a POSIX shell on PATH without having /bin/sh.
  const shell = (yield* fileSystem.exists("/bin/sh").pipe(Effect.orElseSucceed(() => false)))
    ? "/bin/sh"
    : ((yield* resolve("sh", hostEnvironment)) ?? "/bin/sh");

  const run = (command: string, args: ReadonlyArray<string>) =>
    runner.run({ command, args, timeout: "5 seconds" }).pipe(Effect.option);

  const readCgroupFile = (controlGroup: string, file: string) =>
    fileSystem
      .readFileString(path.join("/sys/fs/cgroup", controlGroup, file))
      .pipe(Effect.orElseSucceed(() => ""));

  // Old agents keep their scopes when the server is killed, and the restarted
  // server resumes their sessions. Stop them first, so two copies of one
  // session never work in the same worktree.
  const stopLeftoverAgents = (systemctl: string) =>
    Effect.gen(function* () {
      const shown = yield* run(systemctl, [
        "--user",
        "show",
        ownedSlice,
        "--property=ActiveState,ControlGroup",
      ]);
      if (shown._tag === "None") return;
      const values = parseKeyValues(shown.value.stdout);
      if (values.get("ActiveState") !== "active") return;
      // An active slice can be empty once its last agent exited.
      const controlGroup = values.get("ControlGroup") ?? "";
      const events = controlGroup ? yield* readCgroupFile(controlGroup, "cgroup.events") : "";
      if (parseCgroupCounter(events, "populated") === 0) return;
      yield* Effect.logWarning("Stopping agents left by a previous server", { slice: ownedSlice });
      // Agents get SIGTERM, then SIGKILL after their stop timeout.
      const stopped = yield* runner
        .run({ command: systemctl, args: ["--user", "stop", ownedSlice], timeout: "30 seconds" })
        .pipe(Effect.option);
      if (stopped._tag === "None" || stopped.value.code !== 0) {
        yield* Effect.logWarning("Could not stop agents left by a previous server", {
          slice: ownedSlice,
          stderr: stopped._tag === "Some" ? stopped.value.stderr.trim() : undefined,
        });
      }
    });

  // Runs once, on the first agent or terminal launch. It proves this process
  // can reach a systemd user manager, stops agents a previous server left,
  // creates the agents slice, and sets its limits.
  const systemd = yield* Effect.cached(
    Effect.gen(function* () {
      const runtimeDir = hostEnvironment.XDG_RUNTIME_DIR;
      if (runtimeDir === undefined || runtimeDir.length === 0) return undefined;
      const systemdRun = yield* resolve("systemd-run", hostEnvironment);
      const systemctl = yield* resolve("systemctl", hostEnvironment);
      if (systemdRun === null || systemctl === null) return undefined;
      yield* stopLeftoverAgents(systemctl);
      const probe = (options: ReadonlyArray<string>) =>
        run(systemdRun, [
          "--user",
          "--scope",
          "--quiet",
          "--collect",
          `--slice=${AGENT_SLICE}`,
          ...options,
          "--",
          "true",
        ]).pipe(Effect.map((result) => result._tag === "Some" && result.value.code === 0));
      // Older managers reject OOMPolicy on scopes. Keep their supported options.
      const stopOptions = [STOP_TIMEOUT_OPTION];
      const oomOptions = [...stopOptions, "--property=OOMPolicy=continue"];
      const scopeOptions = (yield* probe(oomOptions))
        ? oomOptions
        : (yield* probe(stopOptions))
          ? stopOptions
          : undefined;
      if (scopeOptions === undefined) {
        yield* Effect.logInfo("Agent scopes are off: no systemd user manager");
        return undefined;
      }
      // An unreadable meminfo keeps the throttle, as before swap was checked.
      const hasSwap = yield* fileSystem.readFileString("/proc/meminfo").pipe(
        Effect.map((text) => /^SwapTotal:\s*0 kB$/m.exec(text) === null),
        Effect.orElseSucceed(() => true),
      );
      const limits = agentSliceMemoryLimits(NodeOS.totalmem(), hasSwap);
      const limited = yield* run(systemctl, [
        "--user",
        "set-property",
        "--runtime",
        AGENT_SLICE,
        `MemoryHigh=${limits.high}`,
        `MemoryMax=${limits.max}`,
      ]);
      if (limited._tag === "None" || limited.value.code !== 0) {
        yield* Effect.logWarning("Could not set memory limits on the agents slice", {
          stderr: limited._tag === "Some" ? limited.value.stderr.trim() : undefined,
        });
      }
      yield* Effect.logInfo("Agent scopes are on", {
        slice: AGENT_SLICE,
        ...limits,
        oomPolicy: scopeOptions.includes("--property=OOMPolicy=continue"),
      });
      return {
        systemdRun,
        systemctl,
        runtimeDir,
        scopeOptions,
      };
    }),
  );

  // The newest scope per thread, oldest thread first. A thread runs one agent
  // at a time, so only its latest scope can explain a failure.
  const scopeByThread = new Map<
    string,
    { unit: string; oomKilled: boolean; diagnosis?: Effect.Effect<boolean> }
  >();

  const readScope = (systemctl: string, unit: string) =>
    Effect.gen(function* () {
      const shown = yield* run(systemctl, [
        "--user",
        "show",
        unit,
        "--property=LoadState,ActiveState,Result,ControlGroup,OOMKills",
      ]);
      // A failed query says nothing about the scope; the caller keeps the unit.
      if (shown._tag === "None" || shown.value.code !== 0) return undefined;
      const values = parseKeyValues(shown.value.stdout);
      const controlGroup = values.get("ControlGroup") ?? "";
      const memoryEvents = controlGroup ? yield* readCgroupFile(controlGroup, "memory.events") : "";
      const cgroupEvents = controlGroup ? yield* readCgroupFile(controlGroup, "cgroup.events") : "";
      const populated = parseCgroupCounter(cgroupEvents, "populated");
      return {
        loadState: values.get("LoadState") ?? "",
        activeState: values.get("ActiveState") ?? "",
        result: values.get("Result") ?? "",
        oomKills:
          parseCgroupCounter(memoryEvents, "oom_kill") ?? Number(values.get("OOMKills") ?? 0),
        populated: populated === undefined ? undefined : populated === 1,
      } satisfies ScopeState;
    });

  const clearFailed = (systemctl: string, unit: string) =>
    Effect.gen(function* () {
      for (let attempt = 0; attempt < CLEAR_FAILED_ATTEMPTS; attempt++) {
        const state = yield* readScope(systemctl, unit);
        if (state === undefined) return;
        if (state.activeState === "failed") {
          yield* run(systemctl, ["--user", "reset-failed", unit]);
          return;
        }
        if (state.activeState !== "deactivating") return;
        yield* Effect.sleep(CLEAR_FAILED_INTERVAL);
      }
    });

  // Failed scopes stay loaded so we can read their result. Clear them once
  // systemd finishes stopping them.
  const forget = (systemctl: string, unit: string) =>
    clearFailed(systemctl, unit).pipe(Effect.forkIn(layerScope), Effect.asVoid);

  // Drops the oldest thread's scope once it has ended. A scope that still
  // runs moves to the back, so its thread keeps its OOM answer and cleanup.
  const evictOldest = (systemctl: string) =>
    Effect.gen(function* () {
      const oldest = scopeByThread.entries().next();
      if (oldest.done === true) return;
      const [threadId, tracked] = oldest.value;
      const state = yield* readScope(systemctl, tracked.unit);
      // A newer launch replaced it while we read, and forgets it itself.
      if (scopeByThread.get(threadId) !== tracked) return;
      scopeByThread.delete(threadId);
      const status = state === undefined ? "running" : classifyScope(state);
      if (status === "running" || status === "stopping") {
        scopeByThread.set(threadId, tracked);
        return;
      }
      yield* forget(systemctl, tracked.unit);
    });

  // Records a thread's newest scope, or forgets the thread when `unit` is
  // undefined. The replaced scope has its failed state cleared.
  const track = (systemctl: string, threadId: string, unit: string | undefined) =>
    Effect.gen(function* () {
      const previous = scopeByThread.get(threadId);
      scopeByThread.delete(threadId);
      if (unit !== undefined) scopeByThread.set(threadId, { unit, oomKilled: false });
      if (previous !== undefined) yield* forget(systemctl, previous.unit);
      if (scopeByThread.size > MAX_TRACKED_THREADS) yield* evictOldest(systemctl);
    });

  const oomKilled: AgentScopeShape["oomKilled"] = (threadId) =>
    Effect.gen(function* () {
      const tracked = scopeByThread.get(threadId);
      if (tracked === undefined) return false;
      if (tracked.oomKilled) return true;
      const scope = yield* systemd;
      if (scope === undefined) return false;
      for (let attempt = 0; attempt < STOPPING_POLL_ATTEMPTS; attempt++) {
        const state = yield* readScope(scope.systemctl, tracked.unit);
        if (tracked.diagnosis) return yield* tracked.diagnosis;
        if (state === undefined) return false;
        const status = classifyScope(state);
        if (status === "running") return false;
        if (status === "stopping") {
          yield* Effect.sleep(STOPPING_POLL_INTERVAL);
          continue;
        }
        yield* forget(scope.systemctl, tracked.unit);
        if (status === "gone") return false;
        yield* Effect.logWarning("Agent scope was killed: out of memory", {
          threadId,
          unit: tracked.unit,
        });
        tracked.oomKilled = true;
        return true;
      }
      return false;
    });

  // The counter is cumulative and vanishes with the last process. The user
  // manager journals counter increments even when it immediately unloads the unit.
  const diagnoseKilledAgent = (unit: string, exitedAt: number, state: ScopeState | undefined) =>
    Effect.gen(function* () {
      const journal = yield* resolve("journalctl", hostEnvironment);
      if (journal) {
        const record = yield* run(journal, [
          "--user",
          "--boot",
          "--quiet",
          "--no-pager",
          "--output=short-unix",
          "--lines=1",
          `USER_UNIT=${unit}`,
          "MESSAGE_ID=fe6faa94e7774663a0da52717891d8ef",
        ]);
        if (record._tag === "Some" && record.value.code === 0) {
          const timestamp = /^(\d+\.\d+) /.exec(record.value.stdout);
          if (timestamp) return Math.abs(Number(timestamp[1]) * 1000 - exitedAt) <= 2000;
        }
      }
      return (state?.oomKills ?? 0) > 0;
    });

  const stop = Effect.fn("AgentScope.stop")(function* (unit: string, exitedBySigkill = false) {
    if (!unit.startsWith("t3code-") || !unit.endsWith(".scope")) return;
    const scope = yield* systemd;
    if (scope === undefined) return;
    const exitedAt = exitedBySigkill ? yield* Clock.currentTimeMillis : undefined;
    const snapshot = yield* Effect.cached(readScope(scope.systemctl, unit));
    if (exitedAt !== undefined) {
      const tracked = Array.from(scopeByThread.values()).find((entry) => entry.unit === unit);
      if (tracked) {
        tracked.diagnosis = yield* Effect.cached(
          snapshot.pipe(Effect.flatMap((state) => diagnoseKilledAgent(unit, exitedAt, state))),
        );
      }
    }
    const state = yield* snapshot;
    if (
      state !== undefined &&
      (state.loadState !== "loaded" || state.activeState !== "active" || state.populated === false)
    )
      return;
    const stopped = yield* run(scope.systemctl, ["--user", "stop", "--no-block", unit]);
    if (stopped._tag === "None" || stopped.value.code !== 0) {
      yield* Effect.logWarning("Could not stop an exited agent's scope", {
        unit,
        exitCode: stopped._tag === "Some" ? stopped.value.code : undefined,
      });
    }
  });

  const clear: AgentScopeShape["clear"] = (threadId) =>
    Effect.gen(function* () {
      if (!scopeByThread.has(threadId)) return;
      const scope = yield* systemd;
      if (scope !== undefined) yield* track(scope.systemctl, threadId, undefined);
    });

  return {
    wrap: Effect.fn("AgentScope.wrap")(function* ({
      command,
      args,
      name,
      threadId,
      env,
      survivesRestart,
    }) {
      const resolved = yield* resolve(command, env ?? hostEnvironment);
      // Leave unresolved commands alone so the spawn reports the missing binary.
      if (resolved === null) return { command, args };
      const scope = yield* systemd;
      if (scope === undefined) return agentScopeCommand({ command: resolved, args, shell });
      const unit = `t3code-${name}-${NodeCrypto.randomUUID().slice(0, 8)}.scope`;
      if (threadId !== undefined) yield* track(scope.systemctl, threadId, unit);
      const systemdScope: AgentSystemdScope = {
        systemdRun: scope.systemdRun,
        runtimeDir: scope.runtimeDir,
        slice: survivesRestart === true ? AGENT_SLICE : ownedSlice,
        unit,
        // Without a thread nothing reads the result, so let systemd unload
        // the unit even when it fails.
        options: threadId === undefined ? [...scope.scopeOptions, "--collect"] : scope.scopeOptions,
      };
      return {
        ...agentScopeCommand({ command: resolved, args, scope: systemdScope, shell }),
        unit,
      };
    }),
    oomKilled,
    stop,
    clear,
  } satisfies AgentScopeShape;
});

export const layer = Layer.effect(AgentScope, make).pipe(Layer.provide(ProcessRunner.layer));
