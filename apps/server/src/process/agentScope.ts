// @effect-diagnostics nodeBuiltinImport:off -- unit names and RAM size come from the host.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

import {
  type AgentCommand,
  AgentScope,
  JobMemory,
  agentScopeCommand,
  type AgentScopeShape,
  type AgentSystemdScope,
} from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { resolveCommandPath } from "@t3tools/shared/shell";
import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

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
 * Watches a cgroup file until the returned function is called; undefined when it can't. The
 * watch is in place when this returns, so a read after it misses nothing.
 */
export const CgroupWatch = Context.Reference<
  (file: string, onChange: (event?: "error") => void) => (() => void) | undefined
>("t3/process/agentScope/CgroupWatch", {
  defaultValue: () => (file, onChange) => {
    try {
      const watcher = NodeFS.watch(file, { persistent: false }, () => onChange());
      watcher.on("error", () => {
        watcher.close();
        onChange("error");
      });
      return () => watcher.close();
    } catch {
      return undefined;
    }
  },
});

/** A kill and the exit it caused are seen at most this far apart. */
const OOM_WINDOW_MS = 2_000;

/** Literal names only. Durable jobs share the slice but outlive their agent. */
const AgentUnit = Schema.String.check(Schema.isPattern(/^t3code-(?!job-)[\w.-]+\.scope$/));
const isAgentUnit = Schema.is(AgentUnit);
const InvocationId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/));
const isInvocationId = Schema.is(InvocationId);

const ProcessIdentity = Schema.Struct({
  pid: Schema.Int.check(Schema.isGreaterThan(1)),
  startTime: Schema.Int,
});

/**
 * What an idle agent left running when it closed, such as a dev server. The programs go on in
 * the agent's scope and stay with the chat, also over a server restart. `left-programs.json` in
 * the state directory is the only record of it.
 */
const LeftPrograms = Schema.Struct({
  unit: AgentUnit,
  invocationId: InvocationId,
  threadId: Schema.String,
  /** The account the agent used: signing out of it ends what it left. */
  instanceId: Schema.String,
  /** Epoch ms. */
  leftAt: Schema.Int,
  jobMemory: Schema.optionalKey(JobMemory),
  /** A crash can come after this record but before any of the monitor journal writes. */
  adopting: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        ...ProcessIdentity.fields,
        cwd: Schema.String,
        output: Schema.String,
        startedAt: Schema.Number,
        description: Schema.String,
        adoptedFrom: Schema.Array(Schema.String),
      }),
    ),
  ),
  /** Only until the agent and its tools have exited. Later, every process belongs to the chat. */
  closing: Schema.optionalKey(
    Schema.Struct({
      agent: ProcessIdentity,
      programs: Schema.Array(ProcessIdentity),
    }),
  ),
});
type LeftPrograms = typeof LeftPrograms.Type;
const isLeftPrograms = Schema.is(LeftPrograms);
const LeftProgramsFile = Schema.fromJsonString(Schema.Array(LeftPrograms));
const decodeLeftPrograms = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(Schema.Unknown)),
);
const encodeLeftPrograms = Schema.encodeSync(LeftProgramsFile);

/**
 * The child slice for one server's agents, named after its state directory.
 * Only one server uses a state directory at a time, so an agent in this slice
 * when the server starts was left by an earlier server on the same state, for
 * example one the launcher killed during an update. Durable jobs in it go on.
 * Other servers on the machine, such as dev servers, have their own slice.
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
  readonly invocationId?: string;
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

const piped = (stdin: string) => /^(?:pipe|socket):/.test(stdin);

const decodeStdin = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      lsfd: Schema.Array(
        Schema.Struct({ pid: Schema.Int, endpoints: Schema.Array(Schema.String) }),
      ),
    }),
  ),
);

type ParentLink = Pick<ScopedProcess, "pid" | "ppid">;

/** A detached program stays unless a live parent or stdin writer ties it to the agent's tools. */
export function programsLeftBy(
  agentPid: number,
  processes: ReadonlyArray<ScopedProcess & { readonly stdin: string; readonly pgid?: number }>,
  writers: ReadonlyMap<number, ReadonlyArray<number>> = new Map(),
  parents: ReadonlyArray<ParentLink> = [],
): ReadonlyArray<number> {
  // Chromium rewrites argv as one string and can move to its own scope without its children.
  const isBrowser = (command: string) =>
    /(?:^|\s)--remote-debugging-/.test(command) ||
    /(?:^|\s)--type=(?:zygote|gpu-process|renderer|utility|crashpad-handler)(?:\s|$)/.test(
      command,
    ) ||
    /(?:^|\s|\/)(?:(?:chrome|chromium)_)?crashpad_handler(?:\s|$)/.test(command);
  const agentGroup = processes.find((proc) => proc.pid === agentPid)?.pgid ?? agentPid;
  const others = processes.filter((proc) => proc.pid !== agentPid);
  const owners = new Set([...others, ...parents].map(({ pid }) => pid));
  const links = [...parents, ...others.filter(({ ppid }) => ppid !== agentPid)];
  const roots = [agentPid];
  for (const proc of others) {
    const { pid, ppid, pgid, stdin, argv } = proc;
    // Providers close their own group. Detached programs can be independent even
    // while the agent is still their parent. Their workers follow them.
    if (
      pgid === agentGroup ||
      (!owners.has(ppid) && (isAcpMcpBridgeArgv(argv) || isBrowser(argv.join(" "))))
    )
      roots.push(pid);
    if (piped(stdin)) {
      const peers = writers.get(pid);
      if (peers) {
        for (const writer of peers) links.push({ pid, ppid: writer });
      } else if (ppid === agentPid || ppid === pgid || owners.has(ppid)) {
        // Without lsfd a live parent is still evidence, an orphan's fd alone isn't.
        roots.push(pid);
      }
    }
  }
  const tools = withWorkers(links, roots);
  return others.filter((proc) => !tools.has(proc.pid)).map((proc) => proc.pid);
}

/** A tool's children end with it. A server's children stay, even those reading from pipes. */
function withWorkers(processes: ReadonlyArray<ParentLink>, roots: ReadonlyArray<number>) {
  const children = Map.groupBy(processes, (proc) => proc.ppid);
  const family = new Set(roots);
  // Set iteration visits each newly added child once, regardless of the order in cgroup.procs.
  for (const pid of family) {
    for (const child of children.get(pid) ?? []) family.add(child.pid);
  }
  return family;
}

interface LinuxProcess extends ScopedProcess {
  readonly pgid: number;
  readonly startTime: number;
}

const identity = ({ pid, startTime }: Pick<LinuxProcess, "pid" | "startTime">) => ({
  pid,
  startTime,
});

function livePrograms(
  processes: ReadonlyArray<LinuxProcess>,
  recorded: ReadonlyArray<typeof ProcessIdentity.Type>,
) {
  const starts = new Map(recorded.map(({ pid, startTime }) => [pid, startTime]));
  return processes.filter(({ pid, startTime }) => starts.get(pid) === startTime);
}

/** Fields 4, 5 and 22 of /proc/<pid>/stat. The command name can itself contain parentheses. */
function parseProcStat(text: string) {
  const closing = text.lastIndexOf(")");
  if (closing < 0) return null;
  const rest = text
    .slice(closing + 1)
    .trim()
    .split(/\s+/);
  const ppid = Number(rest[1]);
  const pgid = Number(rest[2]);
  const startTime = Number(rest[19]);
  return [ppid, pgid, startTime].every((n) => Number.isSafeInteger(n) && n >= 0)
    ? { ppid, pgid, startTime }
    : null;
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
/** A killed process is gone within milliseconds unless it hangs in the kernel, or systemd does. */
const END_LIMIT_MS = 5_000;
const END_POLL_INTERVAL = "50 millis";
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
  const watchFile = yield* CgroupWatch;
  const hostEnvironment = yield* HostProcess.Environment;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const ownedSlice = ownedAgentSlice(stateDir);
  const owns = (unit: string, state: ScopeState) =>
    isAgentUnit(unit) && state.controlGroup?.endsWith(`/${ownedSlice}/${unit}`);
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

  const leftFile = path.join(stateDir, "left-programs.json");
  const leftLock = yield* Semaphore.make(1);
  // A stop matters only to sessions that could still hand over earlier work.
  // Their scopes outlive removal from the live session map, through hand-over.
  const sessions = new Set<{ threadId: string; instanceId: string; stoppedAt?: number }>();
  const trackSession: NonNullable<AgentScopeShape["trackSession"]> = (threadId, instanceId) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const session = { threadId, instanceId };
        sessions.add(session);
        return session;
      }),
      (session) => Effect.sync(() => sessions.delete(session)),
    ).pipe(Effect.asVoid);
  // What the file holds. Mostly there is none.
  let left = yield* fileSystem.readFileString(leftFile).pipe(
    Effect.flatMap(decodeLeftPrograms),
    Effect.map((records) => records.filter(isLeftPrograms)),
    Effect.orElseSucceed((): ReadonlyArray<LeftPrograms> => []),
  );
  const saveLeft = (next: ReadonlyArray<LeftPrograms>) =>
    writeFileStringAtomically({
      filePath: leftFile,
      contents: encodeLeftPrograms(next),
      flush: true,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.andThen(Effect.sync(() => (left = next))),
      Effect.catch((error) =>
        Effect.logWarning("Could not save what an idle agent left running", { error }),
      ),
    );
  const replaceLeft = (record: LeftPrograms, next: LeftPrograms | undefined) =>
    next === record
      ? Effect.void
      : saveLeft(left.flatMap((entry) => (entry === record ? (next ?? []) : entry)));

  // Old agents keep their scopes when the server is killed, and the restarted
  // server resumes their sessions. Stop them first, so two copies of one
  // session never work in the same worktree. Durable jobs are meant to go on;
  // they share this slice where the memory controller can be left out.
  const stopLeftoverAgents = (systemctl: string, values: Map<string, string>) =>
    Effect.gen(function* () {
      const holdsJobs = values.has("DisableControllers");
      if (holdsJobs && left.length > 0) yield* recoverLeft(systemctl);
      if (values.get("ActiveState") !== "active") return;
      // An active slice can be empty once its last agent exited.
      const controlGroup = values.get("ControlGroup") ?? "";
      const events = controlGroup ? yield* readCgroupFile(controlGroup, "cgroup.events") : "";
      if (parseCgroupCounter(events, "populated") === 0) return;
      if (holdsJobs && !controlGroup.endsWith(`/${ownedSlice}`)) return;
      const leftovers = holdsJobs
        ? yield* fileSystem.readDirectory(path.join("/sys/fs/cgroup", controlGroup)).pipe(
            Effect.map((names) =>
              names.filter((name) => isAgentUnit(name) && !left.some(({ unit }) => unit === name)),
            ),
            Effect.tapError((error) =>
              Effect.logWarning("Could not look for agents left by a previous server", { error }),
            ),
            Effect.orElseSucceed((): ReadonlyArray<string> => []),
          )
        : [ownedSlice];
      if (leftovers.length === 0) return;
      yield* Effect.logWarning("Stopping agents left by a previous server", {
        slice: ownedSlice,
        ...(holdsJobs ? { agents: leftovers.length } : {}),
      });
      // Agents get SIGTERM, then SIGKILL after their stop timeout.
      const stopped = yield* runner
        .run({
          command: systemctl,
          args: ["--user", "stop", ...leftovers],
          timeout: "30 seconds",
        })
        .pipe(Effect.option);
      // One that ended by itself in between is gone from the manager: code 5.
      if (
        stopped._tag === "None" ||
        (stopped.value.code !== 0 && !(holdsJobs && Number(stopped.value.code) === 5))
      ) {
        yield* Effect.logWarning("Could not stop agents left by a previous server", {
          slice: ownedSlice,
          stderr: stopped._tag === "Some" ? stopped.value.stderr.trim() : undefined,
        });
      }
    });

  /** Wakes `changes` on every change of a cgroup file; undefined when it can't be watched. */
  const watchCgroupFile = (controlGroup: string, file: string) =>
    Effect.gen(function* () {
      const changes = yield* Queue.sliding<void>(1);
      let failed = false;
      const close = watchFile(path.join("/sys/fs/cgroup", controlGroup, file), (event) => {
        if (event === "error") failed = true;
        Queue.offerUnsafe(changes, undefined);
      });
      return close === undefined
        ? undefined
        : { changes, failed: () => failed, close: Effect.sync(close) };
    });

  // One watch per server. A launch-to-exit delta alone would blame an
  // unrelated kill that happened hours earlier in another scope.
  const watchKills = (group: string) =>
    Effect.gen(function* () {
      const read = readCgroupFile(group, "memory.events").pipe(
        Effect.map((text) => parseCgroupCounter(text, "oom_kill")),
      );
      const watch = yield* watchCgroupFile(group, "memory.events");
      if (watch === undefined) return undefined;
      const initial = yield* read;
      if (initial === undefined) {
        yield* watch.close;
        return undefined;
      }
      let count = initial;
      // When the count rose, newest last. Several agents can be killed seconds apart.
      let raises: ReadonlyArray<number> = [];
      const observe = Effect.gen(function* () {
        const next = yield* read;
        if (next === undefined) return false;
        if (next > count) {
          count = next;
          raises = [...raises.slice(-15), yield* Clock.currentTimeMillis];
        }
        return true;
      });
      yield* Queue.take(watch.changes).pipe(
        Effect.andThen(observe),
        Effect.forever,
        Effect.ensuring(watch.close),
        Effect.forkIn(layerScope, { startImmediately: true }),
      );
      /** Whether a kill after the launch happened at about `at`. The exit can be seen first. */
      const near = (atLaunch: number, at: number) =>
        observe.pipe(
          Effect.map(
            (known) =>
              known &&
              count > atLaunch &&
              raises.some((raisedAt) => Math.abs(raisedAt - at) <= OOM_WINDOW_MS),
          ),
        );
      return { count: () => count, near };
    });

  // Each memory cgroup gets its own writeback work on the same disk. Keep
  // the memory controller on the parent and CPU accounting on every scope.
  const shareMemory = (systemctl: string, current: Map<string, string>) =>
    Effect.gen(function* () {
      if (!current.has("DisableControllers")) return undefined;
      const apply = run(
        systemctl,
        ["--user", "set-property", "--runtime", ownedSlice, "DisableControllers=memory"],
        SETUP_TIMEOUT,
      );
      // A busy slice takes the setting too; refused means the old layout stays.
      const applied = yield* apply;
      if (applied._tag === "None" || applied.value.code !== 0) return undefined;
      let group = current.get("ControlGroup");
      if (!group) {
        // Realize the slice before the first spawn so even its first kill is observable.
        yield* run(systemctl, ["--user", "start", ownedSlice], SETUP_TIMEOUT);
        const shown = yield* run(systemctl, [
          "--user",
          "show",
          ownedSlice,
          "--property=ControlGroup",
        ]);
        if (shown._tag === "None") return undefined;
        group = parseKeyValues(shown.value.stdout).get("ControlGroup");
      }
      if (!group) return undefined;
      const controlGroup = group;
      const controllers = yield* readCgroupFile(controlGroup, "cgroup.subtree_control");
      if (controllers.split(/\s+/).includes("memory")) {
        // A busy subtree can retain its controller. Reapply when the last
        // scope leaves naturally. Never restart a slice to force the change.
        const watch = yield* watchCgroupFile(controlGroup, "cgroup.events");
        const settled = Effect.gen(function* () {
          const events = yield* readCgroupFile(controlGroup, "cgroup.events");
          if (parseCgroupCounter(events, "populated") !== 0) return false;
          yield* apply;
          return true;
        });
        if (yield* settled) {
          if (watch) yield* watch.close;
        } else if (watch) {
          yield* Queue.take(watch.changes).pipe(
            Effect.andThen(settled),
            Effect.repeat({ until: (done) => done }),
            Effect.ensuring(watch.close),
            Effect.forkIn(layerScope, { startImmediately: true }),
          );
        }
      }
      return { controlGroup, kills: yield* watchKills(controlGroup) };
    });

  // Runs once, on recovery or on the first agent or terminal launch. It belongs to the server:
  // a caller that stops waiting must not cut it short and leave the next one to start it over.
  const systemdStart = yield* Effect.cached(
    Effect.gen(function* () {
      const runtimeDir = hostEnvironment.XDG_RUNTIME_DIR;
      if (runtimeDir === undefined || runtimeDir.length === 0) return undefined;
      const systemdRun = yield* resolve("systemd-run", hostEnvironment);
      const systemctl = yield* resolve("systemctl", hostEnvironment);
      if (systemdRun === null || systemctl === null) return undefined;
      const shown = yield* run(
        systemctl,
        ["--user", "show", ownedSlice, "--property=ActiveState,ControlGroup,DisableControllers"],
        SETUP_TIMEOUT,
      );
      if (shown._tag === "None") {
        yield* Effect.logWarning("Agent scopes are off: the systemd user manager does not answer");
        return undefined;
      }
      const current = parseKeyValues(shown.value.stdout);
      yield* stopLeftoverAgents(systemctl, current);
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
      const shared = yield* shareMemory(systemctl, current);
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
        shared,
      };
    }).pipe(Effect.forkIn(layerScope, { startImmediately: true })),
  );
  const systemd = systemdStart.pipe(
    Effect.flatMap(Fiber.await),
    // Cut short only when the server closes: then there is no scope to look after.
    Effect.flatMap((exit) => (Exit.hasInterrupts(exit) ? Effect.succeed(undefined) : exit)),
  );

  // The newest scope per thread, oldest thread first. A thread runs one agent
  // at a time, so only its latest scope can explain a failure.
  const scopeByThread = new Map<
    string,
    {
      unit: string;
      oomKilled: boolean;
      diagnosis?: Effect.Effect<boolean>;
      /** With shared memory: answered once, when the agent's exit was looked at. */
      shared?: {
        readonly atLaunch: number | undefined;
        readonly killed: Deferred.Deferred<boolean>;
        looking: boolean;
      };
    }
  >();

  const readScope = (systemctl: string, unit: string, timeout?: Duration.Input) =>
    Effect.gen(function* () {
      const shown = yield* run(
        systemctl,
        [
          "--user",
          "show",
          unit,
          "--property=LoadState,ActiveState,Result,ControlGroup,OOMKills,InvocationID",
        ],
        timeout,
      );
      // A failed query says nothing about the scope; the caller keeps the unit.
      if (shown._tag === "None" || shown.value.code !== 0) return undefined;
      const values = parseKeyValues(shown.value.stdout);
      const controlGroup = values.get("ControlGroup") ?? "";
      const memoryEvents = controlGroup ? yield* readCgroupFile(controlGroup, "memory.events") : "";
      const cgroupEvents = controlGroup ? yield* readCgroupFile(controlGroup, "cgroup.events") : "";
      const populated = parseCgroupCounter(cgroupEvents, "populated");
      return {
        loadState: values.get("LoadState") ?? "",
        invocationId: values.get("InvocationID") ?? "",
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
  const track = (
    systemctl: string,
    threadId: string,
    unit: string | undefined,
    shared?: { readonly atLaunch: number | undefined },
  ) =>
    Effect.gen(function* () {
      const previous = scopeByThread.get(threadId);
      scopeByThread.delete(threadId);
      if (unit !== undefined)
        scopeByThread.set(threadId, {
          unit,
          oomKilled: false,
          ...(shared && {
            shared: {
              atLaunch: shared.atLaunch,
              killed: Deferred.makeUnsafe<boolean>(),
              looking: false,
            },
          }),
        });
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
      if (tracked.shared) {
        const { atLaunch, killed, looking } = tracked.shared;
        const kills = scope.shared?.kills;
        // The turn can end before the exit is looked at. Wait for that only when
        // something was killed just now, so other failures are told at once.
        if (!looking) {
          if (atLaunch === undefined || kills === undefined) return false;
          if (!(yield* kills.near(atLaunch, yield* Clock.currentTimeMillis))) return false;
        }
        const answer = yield* Deferred.await(killed).pipe(
          Effect.timeoutOption(OOM_WINDOW_MS),
          Effect.map(Option.getOrElse(() => false)),
        );
        if (answer && !tracked.oomKilled) {
          tracked.oomKilled = true;
          yield* Effect.logWarning("Agent was killed: out of memory", {
            threadId,
            unit: tracked.unit,
          });
        }
        return answer;
      }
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
  const lastUnitKill = (unit: string) =>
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
          if (timestamp) return Number(timestamp[1]) * 1000;
        }
      }
      return undefined;
    });

  const diagnoseKilledAgent = (unit: string, exitedAt: number, state: ScopeState | undefined) =>
    Effect.gen(function* () {
      const last = yield* lastUnitKill(unit);
      return last === undefined ? (state?.oomKills ?? 0) > 0 : Math.abs(last - exitedAt) <= 2000;
    });

  const jobMemory = Effect.fnUntraced(function* (unit: string, scopeAtStart?: number) {
    const shared = (yield* systemd)?.shared;
    const sharedAtStart = shared
      ? parseCgroupCounter(yield* readCgroupFile(shared.controlGroup, "memory.events"), "oom_kill")
      : undefined;
    return {
      unit,
      ...(scopeAtStart === undefined ? {} : { scopeAtStart }),
      ...(sharedAtStart === undefined ? {} : { sharedAtStart }),
    };
  });

  const jobOom: NonNullable<AgentScopeShape["jobOom"]> = ({ unit, scopeAtStart, sharedAtStart }) =>
    Effect.gen(function* () {
      if (!/^t3code-[\w.-]+\.scope$/.test(unit)) return;
      const scope = yield* systemd;
      if (!scope) return;
      const own = scopeAtStart === undefined && /^t3code-(?:job|monitor)-/.test(unit);
      if (scope.shared) {
        const root = scope.shared.controlGroup;
        const group = path.join(root, unit);
        const events = yield* readCgroupFile(group, "memory.events");
        if (events) {
          const count = parseCgroupCounter(events, "oom_kill");
          if (count !== undefined && count > (scopeAtStart ?? 0)) return own ? "job" : "shared";
          return;
        }
        // The parent can be the only memory controller. Never attribute its total
        // to this command or use a count from before the job started.
        const total = parseCgroupCounter(yield* readCgroupFile(root, "memory.events"), "oom_kill");
        if (sharedAtStart === undefined || total === undefined || total <= sharedAtStart) return;
        if (own && (yield* lastUnitKill(unit)) !== undefined) return "job";
        return "shared";
      }
      const state = yield* readScope(scope.systemctl, unit);
      if ((state?.oomKills ?? 0) > (scopeAtStart ?? 0)) return own ? "job" : "shared";
      if (
        own &&
        (state?.result === "oom-kill" ||
          (!state?.controlGroup && (yield* lastUnitKill(unit)) !== undefined))
      )
        return "job";
    });

  const stop = Effect.fn("AgentScope.stop")(function* (unit: string, exitedBySigkill = false) {
    if (!isAgentUnit(unit)) return;
    const scope = yield* systemd;
    if (scope === undefined) return;
    const exitedAt = exitedBySigkill ? yield* Clock.currentTimeMillis : undefined;
    const snapshot = yield* Effect.cached(readScope(scope.systemctl, unit));
    const tracked = Array.from(scopeByThread.values()).find((entry) => entry.unit === unit);
    if (tracked?.shared) {
      // Only a raw SIGKILL of this exact agent can claim a shared event.
      // Freeze the answer at exit, before cleanup or another thread's kill.
      const { atLaunch, killed, looking } = tracked.shared;
      const kills = scope.shared?.kills;
      if (!looking) {
        tracked.shared.looking = true;
        yield* (
          exitedAt !== undefined && atLaunch !== undefined && kills !== undefined
            ? kills.near(atLaunch, exitedAt)
            : Effect.succeed(false)
        ).pipe(
          Effect.flatMap((answer) => Deferred.succeed(killed, answer)),
          Effect.uninterruptible,
        );
      }
    } else if (exitedAt !== undefined) {
      if (tracked) {
        tracked.diagnosis = yield* Effect.cached(
          snapshot.pipe(Effect.flatMap((state) => diagnoseKilledAgent(unit, exitedAt, state))),
        );
      }
    }
    const state = yield* snapshot;
    if (
      !state ||
      !owns(unit, state) ||
      state.loadState !== "loaded" ||
      state.activeState !== "active" ||
      state.populated === false
    )
      return;
    if (left.some((entry) => entry.unit === unit)) {
      const kept = yield* Effect.gen(function* () {
        const record = left.find((entry) => entry.unit === unit);
        if (!record) return false;
        const next = matches(record, state)
          ? yield* finishHandOver(record, state, false)
          : undefined;
        yield* replaceLeft(record, next);
        return next !== undefined;
      }).pipe(leftLock.withPermit);
      if (kept) return;
    }
    const stopped = yield* run(scope.systemctl, ["--user", "stop", "--no-block", unit]);
    if (stopped._tag === "None" || stopped.value.code !== 0) {
      yield* Effect.logWarning("Could not stop an exited agent's scope", {
        unit,
        exitCode: stopped._tag === "Some" ? stopped.value.code : undefined,
      });
    }
  });

  const end: NonNullable<AgentScopeShape["end"]> = Effect.fn("AgentScope.end")(function* (unit) {
    if (!isAgentUnit(unit)) return true;
    const scope = yield* systemd;
    if (scope === undefined) return true;
    const deadline = (yield* Clock.currentTimeMillis) + END_LIMIT_MS;
    // Stop targets the invocation we find now. An earlier owner may still be on file.
    let invocationId: string | undefined;
    const remaining = Clock.currentTimeMillis.pipe(Effect.map((now) => deadline - now));
    // A Stop waits for this, so a systemd that does not answer may not hold it up either.
    const patience = remaining.pipe(Effect.map((ms) => Math.min(1_500, Math.max(200, ms))));
    while (true) {
      const state = yield* readScope(scope.systemctl, unit, yield* patience);
      if (
        state !== undefined &&
        (state.loadState !== "loaded" || state.controlGroup === "" || state.populated === false)
      )
        return true;
      if (state && !owns(unit, state)) return true;
      if (state && invocationId && state.invocationId !== invocationId) return true;
      if (state?.invocationId) invocationId = state.invocationId;
      if ((yield* remaining) <= 0) return false;
      if (state)
        yield* run(scope.systemctl, ["--user", "kill", "--signal=SIGKILL", unit], yield* patience);
      yield* Effect.sleep(END_POLL_INTERVAL);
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
  ): Effect.Effect<LinuxProcess | "exited" | "unreadable"> =>
    Effect.gen(function* () {
      const stat = yield* fileSystem.readFileString(`/proc/${pid}/stat`).pipe(Effect.result);
      if (stat._tag === "Failure") return isNotFound(stat.failure) ? "exited" : "unreadable";
      const info = parseProcStat(stat.success);
      if (info === null) return "unreadable";
      const cmdline = yield* fileSystem.readFileString(`/proc/${pid}/cmdline`).pipe(Effect.result);
      if (cmdline._tag === "Failure") return isNotFound(cmdline.failure) ? "exited" : "unreadable";
      return { pid, ...info, argv: parseProcCmdline(cmdline.success) };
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

  /** What runs in a scope: "gone" once it ended, undefined when that can't be told. */
  const processesInScope = (state: ScopeState | undefined) =>
    Effect.gen(function* () {
      if (state === undefined) return undefined;
      if (classifyScope(state) === "gone") return "gone" as const;
      const controlGroup = state.controlGroup ?? "";
      if (controlGroup.length === 0) return undefined;
      const pids = yield* collectCgroupPids(controlGroup);
      if (pids === null) return undefined;
      const processes: Array<LinuxProcess> = [];
      for (const pid of pids) {
        const proc = yield* readScopedLinuxProcess(pid);
        if (proc === "exited") continue;
        if (proc === "unreadable") return undefined;
        processes.push(proc);
      }
      return processes;
    });

  const hasExtraLiveProcesses: NonNullable<AgentScopeShape["hasExtraLiveProcesses"]> = (threadId) =>
    Effect.gen(function* () {
      const tracked = scopeByThread.get(threadId);
      const scope = yield* systemd;
      if (tracked !== undefined && scope !== undefined) {
        const processes = yield* processesInScope(yield* readScope(scope.systemctl, tracked.unit));
        // Fail closed when an active tracked scope cannot be read.
        if (processes === undefined) return true;
        if (processes === "gone") return false;
        return hasExtraProcessesInScope(processes, process.pid, launcherPid());
      }
      return yield* hasExtraLinuxProcMarkerProcesses(threadId);
    });

  const goesOn: NonNullable<AgentScopeShape["goesOn"]> = (unit) =>
    Effect.gen(function* () {
      const record = left.find((entry) => entry.unit === unit);
      const scope = yield* systemd;
      if (record === undefined || scope === undefined) return false;
      const state = yield* readScope(scope.systemctl, unit);
      if (state && !matches(record, state)) return false;
      if (ended(record, state)) return false;
      if (!record.closing) return true;
      const processes = yield* processesInScope(state);
      if (processes === undefined) return true;
      return processes !== "gone" && livePrograms(processes, record.closing.programs).length > 0;
    });

  const matches = (record: LeftPrograms, state: ScopeState) =>
    record.invocationId === state.invocationId && owns(record.unit, state);

  // An unanswered query is no evidence of exit. A new invocation means the old one ended.
  const ended = (record: LeftPrograms, state: ScopeState | undefined) =>
    state !== undefined &&
    (state.populated === false ||
      classifyScope(state) === "gone" ||
      (!!state.invocationId && record.invocationId !== state.invocationId));

  // A program can stop by itself, or some time after systemctl accepted a Stop.
  const watchLeft = (
    systemctl: string,
    { unit, invocationId }: LeftPrograms,
    group?: string,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const watch = group ? yield* watchCgroupFile(group, "cgroup.events") : undefined;
      const same = (entry: LeftPrograms) =>
        entry.unit === unit && entry.invocationId === invocationId;
      const check = Effect.gen(function* () {
        const record = left.find(same);
        if (!record) return "done" as const;
        const state = yield* readScope(systemctl, unit);
        if (!state) return "retry" as const;
        if (ended(record, state)) {
          yield* replaceLeft(record, undefined);
          return left.some(same) ? ("retry" as const) : ("done" as const);
        }
        if (group) return "watch" as const;
        // Startup could not read this scope. Resume recovery once it answers again.
        if (!matches(record, state)) return "retry" as const;
        yield* replaceLeft(record, yield* finishHandOver(record, state, true));
        yield* watchLeft(systemctl, record, state.controlGroup);
        return "done" as const;
      }).pipe(leftLock.withPermit);

      // Check once after subscribing, in case it exited while the record was being saved.
      yield* check.pipe(
        Effect.tap((next) => {
          if (next === "done") return Effect.void;
          return next === "watch" && watch && !watch.failed()
            ? Queue.take(watch.changes)
            : Effect.sleep("1 minute");
        }),
        Effect.repeat({ until: (next) => next === "done" }),
        Effect.ensuring(watch?.close ?? Effect.void),
        Effect.forkIn(layerScope),
      );
    });

  // A parent (notably Chrome) can move into its own scope without its workers. Follow only
  // missing links, once each. Outside pids are never candidates for recording or signalling.
  const outsideParents = (
    processes: ReadonlyArray<LinuxProcess>,
    agent: typeof ProcessIdentity.Type,
  ) =>
    Effect.gen(function* () {
      const known = new Set(processes.map(({ pid }) => pid));
      const parents = new Set(processes.map(({ ppid }) => ppid));
      const links: ParentLink[] = [];
      for (const pid of parents) {
        if (pid <= 1 || known.has(pid) || pid === process.pid || pid === launcherPid()) continue;
        const info = yield* fileSystem.readFileString(`/proc/${pid}/stat`).pipe(
          Effect.map(parseProcStat),
          Effect.orElseSucceed(() => null),
        );
        if (!info || info.startTime < agent.startTime) continue;
        links.push({ pid, ppid: info.ppid });
        parents.add(info.ppid);
      }
      if (links.length === 0) return links;
      const connected = withWorkers(links, [...known]);
      return links.filter(({ pid }) => connected.has(pid));
    });

  // The agent can still be there after a close timeout or a crash.
  // Sweep once. A server that forks again later owns even its reparented children.
  const finishHandOver = (record: LeftPrograms, state: ScopeState, recovery: boolean) =>
    Effect.gen(function* () {
      const { closing, ...owner } = record;
      if (!closing) return record;
      const processes = yield* processesInScope(state);
      if (processes === undefined || processes === "gone") return record;
      const programs = livePrograms(processes, closing.programs);
      if (!recovery && programs.length === 0) return undefined;
      const parents = yield* outsideParents(processes, closing.agent);
      const kept = withWorkers(
        [...processes, ...parents],
        programs.map(({ pid }) => pid),
      );
      for (const { pid, startTime } of processes) {
        if (pid <= 1 || kept.has(pid)) continue;
        if (pid === closing.agent.pid && startTime !== closing.agent.startTime) continue;
        // The pid can exit, move or be reused between the scope listing and this signal.
        const group = yield* fileSystem
          .readFileString(`/proc/${pid}/cgroup`)
          .pipe(Effect.orElseSucceed(() => ""));
        if (!group.split("\n").some((line) => (line + "/").startsWith(`0::${state.controlGroup}/`)))
          continue;
        const stat = yield* fileSystem
          .readFileString(`/proc/${pid}/stat`)
          .pipe(Effect.orElseSucceed(() => ""));
        if (parseProcStat(stat)?.startTime === startTime) sendSignal(pid, "SIGKILL");
      }
      return owner;
    });

  const recoverLeft = (systemctl: string) =>
    Effect.gen(function* () {
      const kept: LeftPrograms[] = [];
      for (const record of left) {
        const state = yield* readScope(systemctl, record.unit);
        if (ended(record, state)) continue;
        if (!state || !matches(record, state)) {
          if (!state || !state.invocationId) yield* watchLeft(systemctl, record);
          kept.push(record);
          continue;
        }
        yield* watchLeft(systemctl, record, state.controlGroup);
        kept.push((yield* finishHandOver(record, state, true)) ?? record);
      }
      if (kept.length !== left.length || kept.some((entry, i) => entry !== left[i]))
        yield* saveLeft(kept);
    }).pipe(leftLock.withPermit);

  const handOver: NonNullable<AgentScopeShape["handOver"]> = (input) =>
    Effect.gen(function* () {
      const { unit, threadId, instanceId } = input;
      if (!isAgentUnit(unit)) return;
      const scope = yield* systemd;
      // Older managers stop the whole slice at a restart, so there an agent's work ends with it.
      if (scope?.shared === undefined) return;
      for (const session of sessions) {
        if (
          session.threadId === threadId &&
          session.instanceId === instanceId &&
          session.stoppedAt !== undefined &&
          session.stoppedAt >= input.turnBeganAt
        )
          return;
      }
      const state = yield* readScope(scope.systemctl, unit);
      if (!state || !owns(unit, state) || !isInvocationId(state.invocationId)) return;
      const processes = yield* processesInScope(state);
      if (processes === undefined || processes === "gone") return;
      const agent = agentOf(processes);
      if (agent === undefined) return;
      const parents = yield* outsideParents(processes, agent);
      const pids = new Set(processes.map((proc) => proc.pid));
      const owners = new Set([...pids, ...parents.map(({ pid }) => pid)]);
      const withStdin = [];
      for (const proc of processes) {
        const stdin =
          proc.pgid !== agent.pgid && (proc.ppid === agent.pid || !owners.has(proc.ppid))
            ? yield* fileSystem
                .readLink(`/proc/${proc.pid}/fd/0`)
                .pipe(Effect.orElseSucceed(() => ""))
            : "";
        withStdin.push({ ...proc, stdin });
      }
      const writers = new Map<number, number[]>();
      if (withStdin.some(({ stdin }) => piped(stdin))) {
        const peers = yield* run(
          "lsfd",
          ["-Jo", "PID,ENDPOINTS", "-p", [...pids].join(","), "-Q", "FD == 0"],
          "1 second",
        );
        if (peers._tag === "Some" && peers.value.code === 0) {
          const rows = Option.getOrUndefined(decodeStdin(peers.value.stdout))?.lsfd ?? [];
          // ENDPOINTS entries are pid,command,fd-mode. Another reader isn't a writer.
          for (const { pid, endpoints } of rows) {
            writers.set(
              pid,
              endpoints.filter((end) => end.endsWith("w")).map((end) => Number.parseInt(end, 10)),
            );
          }
        }
      }
      const kept = new Set(programsLeftBy(agent.pid, withStdin, writers, parents));
      if (kept.size === 0) return;
      const programs = processes.filter(({ pid }) => kept.has(pid)).map(identity);
      const leftAt = yield* Clock.currentTimeMillis;
      const record = {
        unit,
        invocationId: state.invocationId,
        threadId,
        instanceId,
        leftAt,
        closing: { agent: identity(agent), programs },
      };
      if (left.some((entry) => entry.unit === unit && matches(entry, state))) return;
      yield* saveLeft([...left.filter((entry) => entry.unit !== unit), record]);
      if (left.includes(record)) yield* watchLeft(scope.systemctl, record, state.controlGroup);
    }).pipe(leftLock.withPermit);

  const agentOf = (processes: ReadonlyArray<LinuxProcess>) =>
    processes.find(({ ppid }) => ppid === process.pid || ppid === launcherPid());

  const ownOutput: NonNullable<AgentScopeShape["ownOutput"]> = (unit) =>
    Effect.gen(function* () {
      const scope = yield* systemd;
      if (scope?.shared === undefined) return [];
      const state = yield* readScope(scope.systemctl, unit);
      if (!state || !owns(unit, state)) return [];
      const processes = yield* processesInScope(state);
      if (processes === undefined || processes === "gone") return [];
      const agent = agentOf(processes);
      if (agent === undefined) return [];
      // Start times count hundredths of a second on a clock that a container can hide, so this
      // server's own start and age tell what it says now.
      const self = parseProcStat(yield* fileSystem.readFileString(`/proc/${process.pid}/stat`));
      if (self === null) return [];
      const nowMs = self.startTime * 10 + process.uptime() * 1_000;
      const commands: AgentCommand[] = [];
      for (const { pid, ppid, pgid, startTime, argv } of processes) {
        if (ppid !== agent.pid || pgid !== pid || pid === agent.pid) continue;
        // A command that exits during the scan loses its /proc entries. Keep scanning its siblings.
        const link = (name: string) =>
          fileSystem.readLink(`/proc/${pid}/${name}`).pipe(Effect.orElseSucceed(() => ""));
        const output = yield* link("fd/1");
        if (output !== (yield* link("fd/2")) || !path.isAbsolute(output)) continue;
        // A deleted file reads as "PATH (deleted)", which is no file either.
        const file = yield* fileSystem.stat(output).pipe(Effect.option);
        if (file._tag === "None" || file.value.type !== "File") continue;
        const cwd = yield* link("cwd");
        if (!cwd) continue;
        commands.push({
          pid,
          startTime,
          ranMs: Math.max(0, nowMs - startTime * 10),
          commandLine: argv.join(" "),
          cwd,
          output,
        });
      }
      return commands;
    }).pipe(Effect.catch(() => Effect.succeed([])));

  const leaving = new Set<string>();
  const leave: NonNullable<AgentScopeShape["leave"]> = (input) =>
    Effect.gen(function* () {
      const { unit, threadId, instanceId } = input;
      const scope = yield* systemd;
      if (scope?.shared === undefined || !isAgentUnit(unit)) return false;
      const state = yield* readScope(scope.systemctl, unit);
      if (!state || !owns(unit, state) || !isInvocationId(state.invocationId)) return false;
      const processes = yield* processesInScope(state);
      if (processes === undefined || processes === "gone") return false;
      const agent = agentOf(processes);
      const programs = input.programs.map(identity);
      if (!agent || livePrograms(processes, programs).length === 0) return false;
      const record = {
        unit,
        invocationId: state.invocationId,
        threadId,
        instanceId,
        leftAt: yield* Clock.currentTimeMillis,
        ...(input.adopting
          ? { adopting: input.adopting, jobMemory: yield* jobMemory(unit, state.oomKills ?? 0) }
          : {}),
        closing: { agent: identity(agent), programs },
      };
      yield* saveLeft([...left.filter((entry) => entry.unit !== unit), record]);
      if (!left.includes(record)) return false;
      leaving.add(unit);
      return true;
    }).pipe(leftLock.withPermit);

  const endLeaving: NonNullable<AgentScopeShape["endLeaving"]> = (unit, kept) =>
    Effect.gen(function* () {
      const record = left.find((entry) => entry.unit === unit);
      const scope = yield* systemd;
      if (!leaving.delete(unit) || !record || !scope) return;
      const state = yield* readScope(scope.systemctl, unit);
      if (state && matches(record, state)) {
        // Keep a fallback until the group ends. Even a clean shutdown can lose the
        // monitor journal if the disk fills after we save the scope.
        const narrowed =
          kept && record.closing
            ? {
                ...record,
                closing: { ...record.closing, programs: kept.map(identity) },
                adopting: (record.adopting ?? []).filter((job) =>
                  kept.some(({ pid, startTime }) => pid === job.pid && startTime === job.startTime),
                ),
              }
            : record;
        yield* replaceLeft(record, yield* finishHandOver(narrowed, state, false));
      }
    }).pipe(leftLock.withPermit);

  const endLeft: NonNullable<AgentScopeShape["endLeft"]> = (owner) =>
    Effect.gen(function* () {
      // An idle session leaves the live map before it gets here. Sign-out can arrive first.
      const now = yield* Clock.currentTimeMillis;
      const matchesOwner = ({
        threadId,
        instanceId,
      }: Pick<LeftPrograms, "threadId" | "instanceId">) =>
        "threadId" in owner ? threadId === owner.threadId : owner.instanceIds.includes(instanceId);
      // Rolling back a failed adoption concerns just this agent. An earlier update
      // may have left other jobs in the same chat.
      const onlyUnit = "threadId" in owner ? owner.unit : undefined;
      if (!onlyUnit) {
        for (const session of sessions) {
          if (matchesOwner(session)) session.stoppedAt = now;
        }
      }
      const owned = left.filter(
        (record) => matchesOwner(record) && (!onlyUnit || onlyUnit === record.unit),
      );
      const scope = owned.length > 0 ? yield* systemd : undefined;
      if (scope === undefined) return;
      for (const record of owned) {
        const { unit } = record;
        const state = yield* readScope(scope.systemctl, unit);
        if (ended(record, state)) continue;
        // The file names the unit, the kernel's path proves that it is one of this server's.
        const stopped =
          state && matches(record, state)
            ? yield* run(scope.systemctl, ["--user", "stop", "--no-block", unit])
            : Option.none();
        if (stopped._tag === "None" || stopped.value.code !== 0)
          yield* Effect.logWarning("Could not end what an idle agent left running", { unit });
      }
      const kept = yield* Effect.filter(left, (record) =>
        owned.includes(record)
          ? Effect.map(readScope(scope.systemctl, record.unit), (state) => !ended(record, state))
          : Effect.succeed(true),
      );
      if (kept.length !== left.length) yield* saveLeft(kept);
    }).pipe(leftLock.withPermit);

  // A server killed during hand-over may have left the agent itself running.
  if (left.length > 0) yield* systemd;

  return {
    sharesAgentMemory: systemd.pipe(Effect.map((scope) => scope?.shared !== undefined)),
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
      // Joined, so that a server which closes meanwhile launches nothing outside a scope.
      const scope = yield* Effect.flatMap(systemdStart, Fiber.join);
      if (scope === undefined) return agentScopeCommand({ command: resolved, args: argv, shell });
      const unit = `t3code-${name}-${NodeCrypto.randomUUID().replaceAll("-", "")}.scope`;
      const isJob = name === "job" || name === "monitor";
      if (threadId !== undefined && !isJob)
        yield* track(
          scope.systemctl,
          threadId,
          unit,
          scope.shared && { atLaunch: scope.shared.kills?.count() },
        );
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
        slice:
          survivesRestart === true && !(scope.shared && name === "job") ? AGENT_SLICE : ownedSlice,
        unit,
        // Without a thread, or with shared memory, nothing reads the result, so
        // let systemd unload the unit even when it fails.
        options:
          isJob || threadId === undefined || scope.shared ? [...options, "--collect"] : options,
      };
      return {
        ...agentScopeCommand({ command: resolved, args: argv, scope: systemdScope, shell }),
        unit,
        ...(isJob ? { jobMemory: yield* jobMemory(unit) } : {}),
      };
    }),
    jobOom,
    oomKilled,
    stop,
    end,
    clear,
    hasExtraLiveProcesses,
    trackSession,
    handOver,
    ownOutput,
    leave,
    endLeaving,
    goesOn,
    left: Effect.sync(() => left),
    endLeft,
  } satisfies AgentScopeShape;
});

export const layer = Layer.effect(AgentScope, make).pipe(Layer.provide(ProcessRunner.layer));
