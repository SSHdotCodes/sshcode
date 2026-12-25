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
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";

import { launcherPid } from "./SpawnLauncher.ts";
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

/** Threads another agent started. */
const isSubagentThreadId = (threadId: string) => threadId.startsWith("thread:delegated-task:");

/**
 * A scope's share of a busy processor. Naming it at all makes the kernel share
 * by scope instead of by process, so one agent's test run cannot crowd out the
 * rest. A chat the user talks to goes ahead of subagents.
 */
const scopeCpuWeight = (threadId: string | undefined) =>
  threadId === undefined || isSubagentThreadId(threadId) ? 100 : 800;

export interface ScopeState {
  readonly loadState: string;
  readonly activeState: string;
  readonly result: string;
  readonly controlGroup?: string;
  /** `oom_kill` from the scope's memory.events, while its cgroup exists. */
  readonly oomKills: number | undefined;
  /** `populated` from the scope's cgroup.events, while its cgroup exists. */
  readonly populated: boolean | undefined;
}

export interface ScopedProcess {
  readonly pid: number;
  readonly ppid: number;
  readonly argv: ReadonlyArray<string>;
}

/** True for SSHCode's own stdio-to-HTTP ACP MCP bridge (`t3 acp-mcp-bridge` / `node .../bin.mjs acp-mcp-bridge`). */
export function isAcpMcpBridgeArgv(argv: ReadonlyArray<string>): boolean {
  if (argv.length < 2 || argv.at(-1) !== "acp-mcp-bridge") return false;
  if (argv.length === 2) return true;
  return /(?:^|\/)bin\.(?:mjs|cjs|js|ts)$/.test(argv.at(-2) ?? "");
}

/**
 * True when a chat's scope contains any live process other than the direct agent process
 * spawned by this server (its parent is the server or, on Linux, the server's process
 * launcher) and its own `acp-mcp-bridge` child, or when
 * the agent itself cannot be found (fail closed for providers without a per-chat scope such
 * as OpenCode or Cursor). Detached `nohup` servers, background builds, and user stdio MCP
 * servers all return `true`.
 */
export function hasExtraProcessesInScope(
  processes: ReadonlyArray<ScopedProcess>,
  serverPid: number,
  launcherPid?: number | undefined,
): boolean {
  if (processes.length === 0) return true;
  const agentRoots = new Set(
    processes
      .filter((proc) => proc.ppid === serverPid || proc.ppid === launcherPid)
      .map((proc) => proc.pid),
  );
  if (agentRoots.size === 0) return true;
  for (const proc of processes) {
    if (agentRoots.has(proc.pid)) continue;
    if (agentRoots.has(proc.ppid) && isAcpMcpBridgeArgv(proc.argv)) continue;
    return true;
  }
  return false;
}

/** Parses `ppid` from Linux `/proc/<pid>/stat` (field 4, index 1 after the final `)`). */
export function parseProcStatPpid(statText: string): number | null {
  const closing = statText.lastIndexOf(")");
  if (closing < 0) return null;
  const rest = statText
    .slice(closing + 1)
    .trim()
    .split(/\s+/);
  const ppid = Number(rest[1]);
  return Number.isInteger(ppid) && ppid >= 0 ? ppid : null;
}

/** Parses NUL-delimited Linux `/proc/<pid>/cmdline` into argv tokens. */
export function parseProcCmdline(cmdlineText: string): ReadonlyArray<string> {
  if (cmdlineText.length === 0) return [];
  const parts = cmdlineText.split("\0");
  while (parts.length > 0 && parts.at(-1) === "") parts.pop();
  return parts;
}

const DARWIN_ENV_ENTRY = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Checks `ps -E -ww -x -o pid=,ppid=,pgid=,command=` output on macOS for any live
 * process belonging to `threadId` (via `T3CODE_THREAD_ID=<id>` on itself or its nearest
 * marked ancestor, covering SIP binaries whose env `ps -E` hides) other than the agent
 * itself and its `acp-mcp-bridge` child.
 */
export function hasExtraDarwinProcessesForThread(
  psStdout: string,
  threadId: string,
  serverPid: number,
): boolean {
  const rows = parseDarwinProcessList(psStdout);
  if (rows.length === 0) return true;
  const parentOf = new Map<number, number>();
  const directChatId = new Map<number, string>();
  const argvByPid = new Map<number, ReadonlyArray<string>>();
  const prefix = `${CHAT_ID_ENV}=`;
  for (const row of rows) {
    parentOf.set(row.pid, row.ppid);
    let chatId: string | undefined;
    let firstEnv = row.words.length;
    for (let i = 0; i < row.words.length; i += 1) {
      const word = row.words[i]!;
      if (firstEnv === row.words.length && DARWIN_ENV_ENTRY.test(word)) {
        firstEnv = i;
      }
      if (word.startsWith(prefix)) {
        chatId = word.slice(prefix.length);
      }
    }
    if (chatId !== undefined) directChatId.set(row.pid, chatId);
    argvByPid.set(row.pid, row.words.slice(0, firstEnv));
  }
  const threadProcesses: Array<ScopedProcess> = [];
  for (const row of rows) {
    let owner: string | undefined;
    const seen = new Set<number>();
    for (let pid: number | undefined = row.pid; pid !== undefined && pid > 1;) {
      if (seen.has(pid)) break;
      seen.add(pid);
      owner = directChatId.get(pid);
      if (owner !== undefined) break;
      pid = parentOf.get(pid);
    }
    if (owner === threadId) {
      threadProcesses.push({
        pid: row.pid,
        ppid: row.ppid,
        argv: argvByPid.get(row.pid) ?? [],
      });
    }
  }
  return hasExtraProcessesInScope(threadProcesses, serverPid);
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
const OOM_POLICY_OPTION = "--property=OOMPolicy=continue";
/**
 * The first launch asks once whether scopes work here, and its answer holds until the server
 * restarts. A server often starts on a busy computer, next to the agents its predecessor left.
 */
const SETUP_TIMEOUT = "30 seconds";
const STOPPING_POLL_INTERVAL = "100 millis";
const STOPPING_POLL_ATTEMPTS = 20;
// A stopping scope can wait out its TimeoutStopSec for a stuck process.
const CLEAR_FAILED_INTERVAL = "1 second";
const CLEAR_FAILED_ATTEMPTS = 120;
const MAX_TRACKED_THREADS = 500;

/**
 * macOS has no cgroups to put agents in. Agents start slightly less urgent (nice 5) instead, and
 * every process they start inherits that, detached ones included, so the window and the server
 * go first when all cores are busy. Terminals belong to the user and keep normal priority.
 *
 * Never a QoS clamp (`taskpolicy -c utility`), which this used before: macOS then keeps all agent
 * work on the few efficiency cores while the performance cores idle. On a 12+4 core M4 Max, 48 busy
 * loops got 2 cores with the clamp and 14.7 with nice 5, for about 1 ms more delay in the server.
 */
export const DARWIN_NICE = "/usr/bin/nice";

/**
 * Carries the chat's id to the agent and everything it starts, so the server
 * can tell which chat a process belongs to.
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
  return { command: DARWIN_NICE, args: ["-n", "5", ...marker, command, ...args] };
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
  const available = yield* fileSystem.exists(DARWIN_NICE).pipe(Effect.orElseSucceed(() => false));
  if (!available) return fallback;

  // Hundreds of processes, each with its whole environment, pass the runner's usual 8 MB.
  const listProcesses = (timeout: Duration.Input) =>
    runner
      .run({
        command: "/bin/ps",
        args: DARWIN_PROCESS_LIST_ARGS,
        timeout,
        maxOutputBytes: 64 * 1024 * 1024,
        outputMode: "error",
      })
      .pipe(Effect.option);

  // Claude starts in its own session, so it outlives a server that quits or crashes, and
  // its background waiters keep waking it. The restarted server resumes the same chat, and
  // two copies would act on it at once. Stop the old ones before the first agent starts.
  const stopLeftoverAgents = yield* Effect.cached(
    Effect.gen(function* () {
      const listed = yield* listProcesses("30 seconds");
      if (listed._tag === "None" || listed.value.code !== 0) {
        yield* Effect.logWarning("Could not look for agents left by a previous server", {
          stderr: listed._tag === "Some" ? listed.value.stderr.trim() : undefined,
        });
        return;
      }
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
    hasExtraLiveProcesses: (threadId) =>
      Effect.gen(function* () {
        const listed = yield* listProcesses("5 seconds");
        // Fail closed if ps fails or cannot list processes cleanly.
        if (listed._tag === "None" || listed.value.code !== 0) return true;
        return hasExtraDarwinProcessesForThread(listed.value.stdout, threadId, process.pid);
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

  const envBinary = (yield* fileSystem
    .exists("/usr/bin/env")
    .pipe(Effect.orElseSucceed(() => false)))
    ? "/usr/bin/env"
    : yield* resolve("env", hostEnvironment);

  const run = (
    command: string,
    args: ReadonlyArray<string>,
    timeout: Duration.Input = "5 seconds",
  ) => runner.run({ command, args, timeout }).pipe(Effect.option);

  const readCgroupFile = (controlGroup: string, file: string) =>
    fileSystem
      .readFileString(path.join("/sys/fs/cgroup", controlGroup, file))
      .pipe(Effect.orElseSucceed(() => ""));

  // Old agents keep their scopes when the server is killed, and the restarted
  // server resumes their sessions. Stop them first, so two copies of one
  // session never work in the same worktree. False when the user manager never answered.
  const stopLeftoverAgents = (systemctl: string) =>
    Effect.gen(function* () {
      const shown = yield* run(
        systemctl,
        ["--user", "show", ownedSlice, "--property=ActiveState,ControlGroup"],
        SETUP_TIMEOUT,
      );
      if (shown._tag === "None") return false;
      const values = parseKeyValues(shown.value.stdout);
      if (values.get("ActiveState") !== "active") return true;
      // An active slice can be empty once its last agent exited.
      const controlGroup = values.get("ControlGroup") ?? "";
      const events = controlGroup ? yield* readCgroupFile(controlGroup, "cgroup.events") : "";
      if (parseCgroupCounter(events, "populated") === 0) return true;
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
      return true;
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
      if (!(yield* stopLeftoverAgents(systemctl))) {
        yield* Effect.logWarning("Agent scopes are off: the systemd user manager does not answer");
        return undefined;
      }
      const probe = (options: ReadonlyArray<string>) =>
        run(
          systemdRun,
          [
            "--user",
            "--scope",
            "--quiet",
            "--collect",
            `--slice=${AGENT_SLICE}`,
            ...options,
            "--",
            "true",
          ],
          SETUP_TIMEOUT,
        ).pipe(Effect.map((result) => result._tag === "Some" && result.value.code === 0));
      // Older managers reject OOMPolicy on scopes. Keep their supported options.
      const stopOptions = [STOP_TIMEOUT_OPTION];
      const oomOptions = [...stopOptions, OOM_POLICY_OPTION];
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
      const limited = yield* run(
        systemctl,
        [
          "--user",
          "set-property",
          "--runtime",
          AGENT_SLICE,
          `MemoryHigh=${limits.high}`,
          `MemoryMax=${limits.max}`,
        ],
        SETUP_TIMEOUT,
      );
      if (limited._tag === "None" || limited.value.code !== 0) {
        yield* Effect.logWarning("Could not set memory limits on the agents slice", {
          stderr: limited._tag === "Some" ? limited.value.stderr.trim() : undefined,
        });
      }
      yield* Effect.logInfo("Agent scopes are on", {
        slice: AGENT_SLICE,
        ...limits,
        oomPolicy: scopeOptions.includes(OOM_POLICY_OPTION),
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
        controlGroup,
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

  const isNotFound = (error: PlatformError.PlatformError) => error.reason._tag === "NotFound";

  const collectCgroupPids = (controlGroup: string): Effect.Effect<ReadonlyArray<number> | null> =>
    Effect.gen(function* () {
      const rootDir = path.join("/sys/fs/cgroup", controlGroup);
      const pids = new Set<number>();
      const visit = (dir: string, isRoot: boolean): Effect.Effect<boolean> =>
        Effect.gen(function* () {
          const procs = yield* fileSystem
            .readFileString(path.join(dir, "cgroup.procs"))
            .pipe(Effect.result);
          if (procs._tag === "Failure") {
            if (isNotFound(procs.failure)) return true;
            return !isRoot;
          }
          for (const line of procs.success.split("\n")) {
            const trimmed = line.trim();
            if (/^\d+$/.test(trimmed)) pids.add(Number(trimmed));
          }
          const entries = yield* fileSystem
            .readDirectory(dir)
            .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
          for (const entry of entries) {
            const child = path.join(dir, entry);
            const info = yield* fileSystem.stat(child).pipe(Effect.option);
            if (info._tag === "Some" && info.value.type === "Directory") {
              yield* visit(child, false);
            }
          }
          return true;
        });
      const ok = yield* visit(rootDir, true);
      return ok ? [...pids] : null;
    });

  const readScopedLinuxProcess = (
    pid: number,
  ): Effect.Effect<ScopedProcess | "exited" | "unreadable"> =>
    Effect.gen(function* () {
      const stat = yield* fileSystem.readFileString(`/proc/${pid}/stat`).pipe(Effect.result);
      if (stat._tag === "Failure") return isNotFound(stat.failure) ? "exited" : "unreadable";
      const ppid = parseProcStatPpid(stat.success);
      if (ppid === null) return "unreadable";
      const cmdline = yield* fileSystem.readFileString(`/proc/${pid}/cmdline`).pipe(Effect.result);
      if (cmdline._tag === "Failure") return isNotFound(cmdline.failure) ? "exited" : "unreadable";
      return { pid, ppid, argv: parseProcCmdline(cmdline.success) } satisfies ScopedProcess;
    });

  const hasExtraLinuxProcMarkerProcesses = (threadId: string): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const entries = yield* fileSystem.readDirectory("/proc").pipe(Effect.result);
      if (entries._tag === "Failure") return true;
      const marker = `${CHAT_ID_ENV}=${threadId}`;
      const matched: Array<ScopedProcess> = [];
      for (const name of entries.success) {
        if (!/^\d+$/.test(name)) continue;
        const pid = Number(name);
        if (pid === process.pid || pid === launcherPid()) continue;
        const environ = yield* fileSystem
          .readFileString(`/proc/${pid}/environ`)
          .pipe(Effect.orElseSucceed(() => ""));
        if (environ.length === 0 || !environ.split("\0").includes(marker)) continue;
        const proc = yield* readScopedLinuxProcess(pid);
        if (proc === "exited") continue;
        if (proc === "unreadable") return true;
        matched.push(proc);
      }
      return hasExtraProcessesInScope(matched, process.pid, launcherPid());
    });

  const hasExtraLiveProcesses: NonNullable<AgentScopeShape["hasExtraLiveProcesses"]> = (threadId) =>
    Effect.gen(function* () {
      const tracked = scopeByThread.get(threadId);
      const scope = yield* systemd;
      if (tracked !== undefined && scope !== undefined) {
        const state = yield* readScope(scope.systemctl, tracked.unit);
        // Fail closed when systemd cannot answer for an active tracked scope.
        if (state === undefined) return true;
        if (classifyScope(state) === "gone") return false;
        const controlGroup = state.controlGroup ?? "";
        if (controlGroup.length === 0) return true;
        const pids = yield* collectCgroupPids(controlGroup);
        if (pids === null) return true;
        const processes: Array<ScopedProcess> = [];
        for (const pid of pids) {
          const proc = yield* readScopedLinuxProcess(pid);
          if (proc === "exited") continue;
          if (proc === "unreadable") return true;
          processes.push(proc);
        }
        return hasExtraProcessesInScope(processes, process.pid, launcherPid());
      }
      return yield* hasExtraLinuxProcMarkerProcesses(threadId);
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
      const found = yield* resolve(command, env ?? hostEnvironment);
      // Leave unresolved commands alone so the spawn reports the missing binary.
      if (found === null) return { command, args };
      // A chat's agent carries its chat's id, as on macOS; `env` would read "=" as a variable.
      const marked = threadId !== undefined && envBinary !== null && !found.includes("=");
      const resolved = marked ? envBinary : found;
      const argv = marked ? [`${CHAT_ID_ENV}=${threadId}`, found, ...args] : args;
      const scope = yield* systemd;
      if (scope === undefined) return agentScopeCommand({ command: resolved, args: argv, shell });
      const unit = `t3code-${name}-${NodeCrypto.randomUUID().slice(0, 8)}.scope`;
      if (threadId !== undefined) yield* track(scope.systemctl, threadId, unit);
      const options = [
        ...scope.scopeOptions,
        // Managers that take OOMPolicy on a scope take this too.
        ...(scope.scopeOptions.includes(OOM_POLICY_OPTION)
          ? [`--property=CPUWeight=${scopeCpuWeight(threadId)}`]
          : []),
      ];
      const systemdScope: AgentSystemdScope = {
        systemdRun: scope.systemdRun,
        runtimeDir: scope.runtimeDir,
        slice: survivesRestart === true ? AGENT_SLICE : ownedSlice,
        unit,
        // Without a thread nothing reads the result, so let systemd unload
        // the unit even when it fails.
        options: threadId === undefined ? [...options, "--collect"] : options,
      };
      return {
        ...agentScopeCommand({ command: resolved, args: argv, scope: systemdScope, shell }),
        unit,
      };
    }),
    oomKilled,
    stop,
    clear,
    hasExtraLiveProcesses,
  } satisfies AgentScopeShape;
});

export const layer = Layer.effect(AgentScope, make).pipe(Layer.provide(ProcessRunner.layer));
