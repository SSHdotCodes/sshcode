// @effect-diagnostics nodeBuiltinImport:off -- fake systemd binaries live in a temp dir.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it, vi } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { ChildProcessSpawner } from "effect/process";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as NodeChildProcess from "node:child_process";

import {
  agentSliceMemoryLimits,
  CgroupWatch,
  CHAT_ID_ENV,
  classifyScope,
  DARWIN_NICE,
  darwinAgentCommand,
  hasExtraDarwinProcessesForThread,
  hasExtraProcessesInScope,
  isLeftoverDarwinAgent,
  make,
  ownedAgentSlice,
  parseDarwinProcessList,
  programsLeftBy,
  type ScopeState,
} from "./agentScope.ts";

const GiB = 1024 ** 3;

const running: ScopeState = {
  loadState: "loaded",
  activeState: "active",
  result: "success",
  oomKills: 0,
  populated: true,
};

describe("classifyScope", () => {
  it("reports an OOM kill only once systemd records it", () => {
    expect(classifyScope({ ...running, activeState: "failed", result: "oom-kill" })).toBe(
      "oom-killed",
    );
    // The agent pipe can close before systemd handles the kill.
    expect(classifyScope({ ...running, oomKills: 1 })).toBe("running");
    expect(classifyScope({ ...running, populated: false })).toBe("stopping");
    expect(classifyScope({ ...running, activeState: "deactivating" })).toBe("stopping");
  });

  it("does not wait on a live agent or a scope that ended for another reason", () => {
    expect(classifyScope(running)).toBe("running");
    expect(classifyScope({ ...running, activeState: "inactive", populated: undefined })).toBe(
      "gone",
    );
    expect(classifyScope({ ...running, loadState: "not-found", activeState: "inactive" })).toBe(
      "gone",
    );
  });
});

describe("agentSliceMemoryLimits", () => {
  it("leaves 6 GB before throttling and 4 GB before a kill on large machines", () => {
    expect(agentSliceMemoryLimits(64 * GiB, true)).toEqual({ high: 58 * GiB, max: 60 * GiB });
  });

  it("still gives agents most of a small machine", () => {
    expect(agentSliceMemoryLimits(8 * GiB, true)).toEqual({ high: 4 * GiB, max: 6 * GiB });
  });

  it("skips the throttle without swap, where it would stall agents instead of a kill", () => {
    expect(agentSliceMemoryLimits(64 * GiB, false)).toEqual({ high: "infinity", max: 60 * GiB });
  });
});

// Runs the real service against a fake user manager. `units` holds the
// ActiveState and Result that `systemctl show` reports for each scope or
// slice, and `calls` records every command in order.
const invocationId = "a".repeat(32);
interface FakeUnit {
  invocationId?: string;
  failNextShow?: boolean;
  onKill?: () => void;
  activeState: string;
  result: string;
  controlGroup?: string;
}

const withFakeSystemd = <A, E>(
  body: (input: {
    readonly scope: Effect.Success<typeof make>;
    /** Another server on the same state, as after a restart. */
    readonly restart: Effect.Effect<Effect.Success<typeof make>, Effect.Error<typeof make>>;
    readonly units: Map<string, FakeUnit>;
    readonly firstKill: Effect.Effect<void>;
    readonly calls: ReadonlyArray<ReadonlyArray<string>>;
    readonly stateDir: string;
    readonly cgroupRoot: string;
    readonly memory: { count: number; populated: boolean; retained: boolean };
    readonly notify: (file: string, event?: "error") => Effect.Effect<void>;
    /** Cgroup files watched now. */
    readonly watched: ReadonlySet<string>;
    readonly watchStarted: Effect.Effect<void>;
    readonly watchEnded: Effect.Effect<void>;
    /** From now on no command answers before its timeout. */
    readonly stall: () => void;
  }) => Effect.Effect<A, E, Scope.Scope>,
  // A user manager older than systemd 253 rejects OOMPolicy on scopes.
  {
    oomPolicy = true,
    journalTimestamp,
    stopFails = false,
    swapKb = 2 * 1024 ** 2,
    noBinSh = false,
    noScopes = false,
    answersAfterSeconds = 0,
    shared = false,
    stdinPeers,
    rejectProperty = false,
    killsBeforeWatch = 0,
  }: {
    readonly oomPolicy?: boolean;
    readonly journalTimestamp?: string;
    readonly stopFails?: boolean;
    readonly noBinSh?: boolean;
    readonly noScopes?: boolean;
    /** How long the busy user manager takes for each answer. */
    readonly answersAfterSeconds?: number;
    readonly shared?: boolean;
    readonly stdinPeers?: ReadonlyArray<{ pid: number; endpoints: string[] }>;
    readonly rejectProperty?: boolean;
    readonly killsBeforeWatch?: number;
    /** SwapTotal in /proc/meminfo; undefined leaves meminfo unreadable. */
    readonly swapKb?: number | undefined;
  } = {},
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const bin = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agent-scope-" });
    for (const name of ["systemd-run", "systemctl", "journalctl", "agent", "sh"])
      NodeFS.writeFileSync(NodePath.join(bin, name), "", { mode: 0o755 });
    const cgroupRoot = NodePath.join(bin, "cgroup");
    const units = new Map<string, FakeUnit>();
    const memory = { count: 0, populated: false, retained: false };
    const watchers = new Map<string, (event?: "error") => void>();
    const watched = new Set<string>();
    const watchStarted = yield* Deferred.make<void>();
    const watchEnded = yield* Deferred.make<void>();
    let stalled = false;
    const stall = () => {
      stalled = true;
    };
    const notify = (file: string, event?: "error") =>
      Effect.gen(function* () {
        watchers.get(file)?.(event);
        for (let turn = 0; turn < 50; turn++) yield* Effect.yieldNow;
      });
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const owned = ownedAgentSlice(stateDir);
    const sharedGroup = "/user.slice/app.slice/" + owned;
    const firstKill = yield* Deferred.make<void>();
    const calls: Array<ReadonlyArray<string>> = [];
    const output = (stdout: string, code = 0): ProcessRunner.ProcessRunOutput => ({
      stdout,
      stderr: "",
      code: ChildProcessSpawner.ExitCode(code),
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutInvalidUtf8: false,
      stderrInvalidUtf8: false,
    });
    const runner = ProcessRunner.ProcessRunner.of({
      run: ({ command, args, timeout }) =>
        Effect.gen(function* () {
          calls.push(args);
          if (args[1] === "kill") yield* Deferred.succeed(firstKill, undefined);
          const timeoutMs = Duration.toMillis(timeout ?? "60 seconds");
          if (stalled) {
            yield* Effect.sleep(timeoutMs);
            return yield* new ProcessRunner.ProcessTimeoutError({
              command,
              argumentCount: args.length,
              timeoutMs,
            });
          }
          if (timeoutMs < answersAfterSeconds * 1_000) {
            return yield* new ProcessRunner.ProcessTimeoutError({
              command,
              argumentCount: args.length,
              timeoutMs,
            });
          }
          if (NodePath.basename(command) === "lsfd") {
            return stdinPeers ? output(JSON.stringify({ lsfd: stdinPeers })) : output("", 1);
          }
          if (NodePath.basename(command) === "journalctl") {
            return output(journalTimestamp ? journalTimestamp + " systemd: OOM" : "");
          }
          if (
            !oomPolicy &&
            NodePath.basename(command) === "systemd-run" &&
            args.includes("--property=OOMPolicy=continue")
          ) {
            return output("", 1);
          }
          const [, verb, unit = ""] = args;
          if (shared && verb === "set-property" && args.includes(owned)) {
            if (rejectProperty) return output("", 1);
            if (!memory.populated) memory.retained = false;
          }
          if (shared && verb === "start" && unit === owned) {
            units.set(owned, { activeState: "active", result: "success" });
          }
          if (stopFails && verb === "stop") {
            return {
              ...output(""),
              stderr: `Failed to stop ${args.at(-1)}: Unit not loaded.`,
              code: ChildProcessSpawner.ExitCode(5),
            };
          }
          if (verb === "reset-failed") units.delete(unit);
          if (verb === "kill") units.get(args.at(-1)!)?.onKill?.();
          if (verb !== "show") return output("");
          const state = units.get(unit);
          if (state?.failNextShow) {
            state.failNextShow = false;
            return output("", 1);
          }
          if (shared && unit === owned) {
            return output(
              state
                ? `ActiveState=active\nControlGroup=${sharedGroup}\nDisableControllers=\n`
                : "ActiveState=inactive\nControlGroup=\nDisableControllers=\n",
            );
          }
          return output(
            state === undefined
              ? "LoadState=not-found\nActiveState=inactive\nResult=success\n"
              : `LoadState=loaded\nActiveState=${state.activeState}\nResult=${state.result}\n` +
                  `ControlGroup=${state.controlGroup ?? ""}\nInvocationID=${state.invocationId ?? invocationId}\n`,
          );
        }),
    });
    // Made-up processes have files of their own, see `inScope`.
    const hostPath = (file: string) =>
      file
        .replace("/sys/fs/cgroup", cgroupRoot)
        .replace(/^\/proc\/(?=41943\d\d\/)/, `${bin}/proc/`);
    const start = make.pipe(
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(
        HostProcess.Environment,
        noScopes ? { PATH: bin } : { PATH: bin, XDG_RUNTIME_DIR: "/run/user/1" },
      ),
      Effect.provideService(CgroupWatch, (file, onChange) => {
        const name = NodePath.basename(file);
        // A kill just before the watch: part of what the first read finds.
        if (name === "memory.events") memory.count += killsBeforeWatch;
        watchers.set(name, onChange);
        watched.add(name);
        if (name === "cgroup.events") Deferred.doneUnsafe(watchStarted, Effect.void);
        return () => {
          watched.delete(name);
          if (name === "cgroup.events") Deferred.doneUnsafe(watchEnded, Effect.void);
        };
      }),
      Effect.provideService(FileSystem.FileSystem, {
        ...fileSystem,
        exists: (file) => (file === "/bin/sh" ? Effect.succeed(!noBinSh) : fileSystem.exists(file)),
        readDirectory: (directory, options) =>
          fileSystem.readDirectory(directory.replace("/sys/fs/cgroup", cgroupRoot), options),
        readLink: (file) => fileSystem.readLink(hostPath(file)),
        readFileString: (path, encoding) =>
          path === "/sys/fs/cgroup" + sharedGroup + "/memory.events"
            ? Effect.sync(() => `oom 99\noom_kill ${memory.count}\n`)
            : path === "/sys/fs/cgroup" + sharedGroup + "/cgroup.events"
              ? Effect.succeed(`populated ${Number(memory.populated)}\n`)
              : path === "/sys/fs/cgroup" + sharedGroup + "/cgroup.subtree_control"
                ? Effect.succeed(memory.retained ? "cpu memory pids" : "cpu pids")
                : path === "/proc/meminfo" && swapKb !== undefined
                  ? Effect.succeed(`MemTotal:       16384 kB\nSwapTotal:      ${swapKb} kB\n`)
                  : fileSystem.readFileString(hostPath(path), encoding),
      }),
    );
    return yield* body({
      scope: yield* start,
      restart: Effect.provide(start, yield* Effect.context<Effect.Services<typeof start>>()),
      units,
      calls,
      firstKill: Deferred.await(firstKill),
      stateDir,
      cgroupRoot,
      memory,
      notify,
      watched,
      watchStarted: Deferred.await(watchStarted),
      watchEnded: Deferred.await(watchEnded),
      stall,
    });
  }).pipe(
    Effect.scoped,
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-scope-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  );

const unitOf = (launch: { readonly args: ReadonlyArray<string> }) =>
  launch.args.find((arg) => arg.startsWith("--unit="))?.slice("--unit=".length) ?? "";

const sliceOf = (launch: { readonly args: ReadonlyArray<string> }) =>
  launch.args.find((arg) => arg.startsWith("--slice="))?.slice("--slice=".length) ?? "";

/** An active scope as systemd and the kernel report it, with the agent itself gone. */
const exitedAgent = (
  units: Map<string, FakeUnit>,
  cgroupRoot: string,
  launch: { readonly args: ReadonlyArray<string> },
  { populated, oomKills }: { readonly populated: boolean; readonly oomKills: number | undefined },
) => {
  const unit = unitOf(launch);
  const controlGroup = `/user.slice/app.slice/${sliceOf(launch)}/${unit}`;
  NodeFS.mkdirSync(NodePath.join(cgroupRoot, controlGroup), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(cgroupRoot, controlGroup, "cgroup.events"),
    `populated ${populated ? 1 : 0}\nfrozen 0\n`,
  );
  // An undefined count leaves memory.events unreadable.
  if (oomKills !== undefined) {
    NodeFS.writeFileSync(
      NodePath.join(cgroupRoot, controlGroup, "memory.events"),
      `low 0\nhigh 0\nmax 0\noom ${oomKills}\noom_kill ${oomKills}\noom_group_kill 0\n`,
    );
  }
  units.set(unit, { activeState: "active", result: "success", controlGroup });
};

/** Scopes an earlier server on the same state left running, as the kernel lists them. */
const leftoverScopes = (cgroupRoot: string, slice: string, names: ReadonlyArray<string>) => {
  const directory = NodePath.join(cgroupRoot, "user.slice/app.slice", slice);
  NodeFS.mkdirSync(directory, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(directory, "cgroup.events"), "populated 1\n");
  for (const name of names) NodeFS.mkdirSync(NodePath.join(directory, name));
};

interface MadeUpProcess {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid?: number;
  readonly started?: number;
  readonly argv: ReadonlyArray<string>;
  readonly stdin: string;
  /** What gets its output, and its errors when that is something else. */
  readonly output?: string;
  readonly errors?: string;
}

const agentPid = 4_194_300;
const theAgent: MadeUpProcess = {
  pid: agentPid,
  ppid: process.pid,
  argv: ["claude"],
  stdin: "socket:[1]",
};
const devServer: MadeUpProcess = {
  pid: 4_194_301,
  ppid: 1,
  argv: ["node", "vite"],
  stdin: "/dev/null",
};
const mcpServer: MadeUpProcess = {
  pid: 4_194_302,
  ppid: agentPid,
  argv: ["node", "mcp.js"],
  stdin: "pipe:[2]",
};

/** Puts made-up processes, and only these, in a scope of a slice. */
const inScope = (
  { units, cgroupRoot }: { units: Map<string, FakeUnit>; cgroupRoot: string },
  slice: string,
  unit: string,
  processes: ReadonlyArray<MadeUpProcess>,
) => {
  const controlGroup = `/user.slice/app.slice/${slice}/${unit}`;
  const group = NodePath.join(cgroupRoot, controlGroup);
  NodeFS.mkdirSync(group, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(group, "cgroup.events"),
    `populated ${processes.length > 0 ? 1 : 0}\n`,
  );
  NodeFS.writeFileSync(
    NodePath.join(group, "cgroup.procs"),
    processes.map(({ pid }) => `${pid}\n`).join(""),
  );
  for (const process of processes) {
    const { pid, ppid, pgid = pid, started = 123, argv, stdin } = process;
    const { output = "socket:[4]", errors = output } = process;
    const proc = NodePath.join(cgroupRoot, "../proc", String(pid));
    NodeFS.rmSync(proc, { recursive: true, force: true });
    NodeFS.mkdirSync(NodePath.join(proc, "fd"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(proc, "stat"),
      `${pid} (x) S ${ppid} ${pgid} ${"0 ".repeat(16)}${started} 0`,
    );
    NodeFS.writeFileSync(NodePath.join(proc, "cgroup"), `0::${controlGroup}\n`);
    NodeFS.writeFileSync(NodePath.join(proc, "cmdline"), `${argv.join("\0")}\0`);
    for (const [fd, target] of [stdin, output, errors].entries())
      NodeFS.symlinkSync(target, NodePath.join(proc, `fd/${fd}`));
    NodeFS.symlinkSync("/work", NodePath.join(proc, "cwd"));
  }
  units.set(unit, { activeState: "active", result: "success", controlGroup });
};

const recordedIn = (stateDir: string): ReadonlyArray<{ readonly unit: string }> => {
  const file = NodePath.join(stateDir, "left-programs.json");
  return NodeFS.existsSync(file) ? JSON.parse(NodeFS.readFileSync(file, "utf8")) : [];
};

const stopsOf = (calls: ReadonlyArray<ReadonlyArray<string>>) =>
  calls.filter(([, verb]) => verb === "stop");
describe("AgentScope service", () => {
  it.effect(
    "finds a job's killed worker before cleanup and after a restart, without blaming another job",
    () =>
      withFakeSystemd(
        ({ scope, restart, units, cgroupRoot, memory }) =>
          Effect.gen(function* () {
            memory.count = 7;
            const start = () =>
              scope.wrap({ command: "agent", args: [], name: "job", survivesRestart: true });
            const first = yield* start();
            const second = yield* start();
            exitedAgent(units, cgroupRoot, first, { populated: true, oomKills: 2 });
            exitedAgent(units, cgroupRoot, second, { populated: true, oomKills: 0 });
            memory.count += 2;
            const next = yield* restart;
            expect(first.jobMemory).toBeDefined();
            expect(yield* next.jobOom!(first.jobMemory!)).toBe("job");
            expect(yield* next.jobOom!(second.jobMemory!)).toBeUndefined();
            const path = NodePath.join(
              cgroupRoot,
              units.get(unitOf(second))!.controlGroup!,
              "memory.events",
            );
            NodeFS.writeFileSync(path, "oom 4\noom_group_kill 1\n");
            expect(yield* next.jobOom!(second.jobMemory!)).toBeUndefined();
          }),
        { shared: true },
      ),
  );

  it.effect("reports only new shared kills, without assigning them to a single command", () =>
    withFakeSystemd(
      ({ scope, memory, restart }) =>
        Effect.gen(function* () {
          memory.count = 4;
          const monitor = yield* scope.wrap({ command: "agent", args: [], name: "monitor" });
          expect(monitor.jobMemory).toBeDefined();
          expect(yield* scope.jobOom!(monitor.jobMemory!)).toBeUndefined();
          memory.count++;
          expect(yield* (yield* restart).jobOom!(monitor.jobMemory!)).toBe("shared");
        }),
      { shared: true },
    ),
  );

  it.effect("two adopted commands share a scope, so even a fresh kill is uncertain", () =>
    withFakeSystemd(
      ({ scope, units, cgroupRoot }) =>
        Effect.gen(function* () {
          const launch = yield* scope.wrap({
            command: "agent",
            args: [],
            name: "claude",
            threadId: "one",
          });
          const memory = { unit: unitOf(launch), scopeAtStart: 2 };
          exitedAgent(units, cgroupRoot, launch, { populated: true, oomKills: 2 });
          expect(yield* scope.jobOom!(memory)).toBeUndefined();
          exitedAgent(units, cgroupRoot, launch, { populated: true, oomKills: 3 });
          expect(yield* scope.jobOom!(memory)).toBe("shared");
        }),
      { shared: true },
    ),
  );

  it.effect("uses only the vanished scope's own OOM record when its counter has gone", () =>
    withFakeSystemd(
      ({ scope, calls }) =>
        Effect.gen(function* () {
          const launch = yield* scope.wrap({ command: "agent", args: [], name: "monitor" });
          expect(launch.jobMemory).toBeDefined();
          expect(yield* scope.jobOom!(launch.jobMemory!)).toBe("job");
          expect(calls.some((args) => args.includes(`USER_UNIT=${unitOf(launch)}`))).toBe(true);
        }),
      { journalTimestamp: "1234.123" },
    ),
  );

  it.effect("a caller that stops waiting does not cut the slow start of systemd short", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const bin = yield* fs.makeTempDirectoryScoped({ prefix: "slow-systemd-" });
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "slow-systemd-state-" });
      for (const name of ["systemd-run", "systemctl", "journalctl"])
        NodeFS.writeFileSync(NodePath.join(bin, name), "", { mode: 0o755 });

      let starts = 0;
      const showStarted = yield* Deferred.make<void>();
      const runner = ProcessRunner.ProcessRunner.of({
        run: ({ command, args }) =>
          Effect.gen(function* () {
            if (args[1] === "show" && args[2]?.endsWith(".slice")) {
              starts++;
              yield* Deferred.succeed(showStarted, undefined);
              yield* Effect.sleep("1500 millis");
              return {
                stdout: "ActiveState=inactive\nControlGroup=\n",
                stderr: "",
                code: ChildProcessSpawner.ExitCode(0),
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              };
            }
            return {
              stdout: NodePath.basename(command) === "journalctl" ? "1234.123 systemd: OOM\n" : "",
              stderr: "",
              code: ChildProcessSpawner.ExitCode(0),
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
            };
          }),
      });

      const scope = yield* make.pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Environment, { PATH: bin, XDG_RUNTIME_DIR: bin }),
        Effect.provideService(ProcessRunner.ProcessRunner, runner),
        Effect.provide(ServerConfig.layerTest(process.cwd(), stateDir)),
      );

      // A recovering monitor waits a second for the answer, not for the whole start.
      const first = yield* scope.jobOom!({ unit: "t3code-monitor-1.scope" }).pipe(
        Effect.timeoutOption("1 second"),
        Effect.forkChild,
      );
      yield* Deferred.await(showStarted);
      yield* TestClock.adjust("1 second");
      expect(Option.isNone(yield* Fiber.join(first))).toBe(true);
      yield* TestClock.adjust("500 millis");
      expect(yield* scope.jobOom!({ unit: "t3code-monitor-2.scope" })).toBe("job");
      expect(starts).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("a server that closes while systemd starts launches no agent outside a scope", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const bin = yield* fs.makeTempDirectoryScoped({ prefix: "close-mid-systemd-" });
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "close-mid-state-" });
      for (const name of ["systemd-run", "systemctl", "journalctl", "claude", "env"])
        NodeFS.writeFileSync(NodePath.join(bin, name), "#!/bin/sh\n", { mode: 0o755 });

      const showStarted = yield* Deferred.make<void>();
      const runner = ProcessRunner.ProcessRunner.of({
        run: ({ args }) =>
          Effect.gen(function* () {
            if (args[1] === "show" && args[2]?.endsWith(".slice")) {
              yield* Deferred.succeed(showStarted, undefined);
              return yield* Effect.never;
            }
            return {
              stdout: "",
              stderr: "",
              code: ChildProcessSpawner.ExitCode(0),
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
            };
          }),
      });

      const layerScope = yield* Scope.make();
      const scope = yield* make.pipe(
        Effect.provideService(Scope.Scope, layerScope),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Environment, { PATH: bin, XDG_RUNTIME_DIR: bin }),
        Effect.provideService(ProcessRunner.ProcessRunner, runner),
        Effect.provide(ServerConfig.layerTest(process.cwd(), stateDir)),
      );

      const wrapped = yield* scope
        .wrap({ command: "claude", args: [], name: "claude", threadId: "t1" })
        .pipe(Effect.forkChild);
      yield* Deferred.await(showStarted);
      yield* Scope.close(layerScope, Exit.void);
      const exit = yield* Fiber.await(wrapped);
      expect(Exit.isFailure(exit)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("shares only memory across agents, helpers and durable jobs", () =>
    withFakeSystemd(
      ({ scope, calls, stateDir }) =>
        Effect.gen(function* () {
          const owned = ownedAgentSlice(stateDir);
          const wrap = (name: string, threadId?: string, survivesRestart = false) =>
            scope.wrap({ command: "agent", args: [], name, threadId, survivesRestart });
          const chat = yield* wrap("claude", "a");
          const job = yield* wrap("job", undefined, true);
          const helper = yield* wrap("mcp");
          const terminal = yield* wrap("terminal", undefined, true);
          expect([chat, job, helper].map(sliceOf)).toEqual([owned, owned, owned]);
          expect(new Set([chat, job, helper].map(unitOf)).size).toBe(3);
          expect(sliceOf(terminal)).toBe("app-t3code-agents.slice");
          expect(chat.args).toContain("--property=CPUWeight=800");
          expect(job.args).toContain("--property=CPUWeight=100");
          expect(calls.filter((args) => args.includes("DisableControllers=memory"))).toEqual([
            ["--user", "set-property", "--runtime", owned, "DisableControllers=memory"],
          ]);
        }),
      { shared: true },
    ),
  );

  it.effect(
    "reapplies the controller change when a job that goes on ends, without stopping it",
    () =>
      withFakeSystemd(
        ({ scope, units, stateDir, calls, cgroupRoot, memory, notify }) =>
          Effect.gen(function* () {
            const owned = ownedAgentSlice(stateDir);
            units.set(owned, { activeState: "active", result: "success" });
            leftoverScopes(cgroupRoot, owned, ["t3code-job-1a2b3c4d.scope"]);
            memory.populated = memory.retained = true;
            const job = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "job",
              survivesRestart: true,
            });
            expect(sliceOf(job)).toBe(owned);
            expect(memory.retained).toBe(true);
            memory.populated = false;
            yield* notify("cgroup.events");
            expect(memory.retained).toBe(false);
            expect(stopsOf(calls)).toEqual([]);
          }),
        { shared: true },
      ),
  );

  it.effect(
    "uses the leaf OOM evidence and original job placement when the manager rejects the property",
    () =>
      withFakeSystemd(
        ({ scope, units, cgroupRoot }) =>
          Effect.gen(function* () {
            const agent = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "t",
              threadId: "a",
            });
            const job = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "job",
              survivesRestart: true,
            });
            expect(sliceOf(job)).toBe("app-t3code-agents.slice");
            exitedAgent(units, cgroupRoot, agent, { populated: true, oomKills: 1 });
            yield* scope.stop(unitOf(agent), true);
            expect(yield* scope.oomKilled("a")).toBe(true);
          }),
        { shared: true, rejectProperty: true },
      ),
  );

  it.effect("requires both a fresh shared kill and this agent's unexpected SIGKILL", () =>
    withFakeSystemd(
      ({ scope, memory, notify }) =>
        Effect.gen(function* () {
          memory.count = 5;
          const agent = (threadId: string) =>
            scope.wrap({ command: "agent", args: [], name: "t", threadId });
          const stale = yield* agent("stale");
          const killed = yield* agent("killed");
          const stopped = yield* agent("stopped");
          const plain = yield* agent("plain");
          yield* scope.stop(unitOf(plain), true);
          expect(yield* scope.oomKilled("plain")).toBe(false);
          memory.count++; // Only a command died.
          yield* notify("memory.events");
          // The agent lives: its exit is awaited for a moment, then it was something else.
          const asked = yield* Effect.forkChild(scope.oomKilled("killed"));
          yield* TestClock.adjust("2 seconds");
          expect(yield* Fiber.join(asked)).toBe(false);
          yield* TestClock.adjust("3 seconds");
          yield* scope.stop(unitOf(stale), true);
          expect(yield* scope.oomKilled("stale")).toBe(false);
          memory.count++;
          yield* notify("memory.events");
          yield* scope.stop(unitOf(stopped));
          yield* scope.stop(unitOf(stopped), true);
          expect(yield* scope.oomKilled("stopped")).toBe(false);
          yield* scope.stop(unitOf(killed), true);
          yield* TestClock.adjust("10 seconds");
          expect(yield* scope.oomKilled("killed")).toBe(true);
          expect(yield* scope.oomKilled("plain")).toBe(false);
          const replacement = yield* agent("killed");
          yield* scope.stop(unitOf(replacement), true);
          expect(yield* scope.oomKilled("killed")).toBe(false);
        }),
      { shared: true },
    ),
  );

  it.effect("waits for the exit when a turn fails before the kill was looked at", () =>
    withFakeSystemd(
      ({ scope, memory }) =>
        Effect.gen(function* () {
          const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
          memory.count++;
          const asked = yield* Effect.forkChild(scope.oomKilled("a"), { startImmediately: true });
          for (let turn = 0; turn < 50; turn++) yield* Effect.yieldNow;
          yield* scope.stop(unitOf(agent), true);
          expect(yield* Fiber.join(asked)).toBe(true);
          expect(yield* scope.oomKilled("a")).toBe(true);
        }),
      { shared: true },
    ),
  );

  it.effect("answers at once when nothing was killed", () =>
    withFakeSystemd(
      ({ scope }) =>
        Effect.gen(function* () {
          yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
          // The test clock stands still, so any wait would hang here.
          expect(yield* scope.oomKilled("a")).toBe(false);
        }),
      { shared: true },
    ),
  );

  it.effect("never blames an agent for a kill from before the watch", () =>
    withFakeSystemd(
      ({ scope }) =>
        Effect.gen(function* () {
          const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
          yield* TestClock.adjust("1 hour");
          yield* scope.stop(unitOf(agent), true);
          expect(yield* scope.oomKilled("a")).toBe(false);
        }),
      { shared: true, killsBeforeWatch: 1 },
    ),
  );

  it.effect("tells two agents killed three seconds apart", () =>
    withFakeSystemd(
      ({ scope, memory, notify }) =>
        Effect.gen(function* () {
          const agent = (threadId: string) =>
            scope.wrap({ command: "agent", args: [], name: "t", threadId });
          const first = yield* agent("first");
          const second = yield* agent("second");
          memory.count++;
          yield* notify("memory.events");
          yield* TestClock.adjust("1 second");
          yield* scope.stop(unitOf(first), true);
          yield* TestClock.adjust("2 seconds");
          memory.count++;
          yield* scope.stop(unitOf(second), true);
          expect(yield* scope.oomKilled("first")).toBe(true);
          expect(yield* scope.oomKilled("second")).toBe(true);
        }),
      { shared: true },
    ),
  );

  it.effect("keeps the old layout when a busy slice refuses the setting", () =>
    withFakeSystemd(
      ({ scope, units, stateDir, cgroupRoot, memory, watched }) =>
        Effect.gen(function* () {
          const owned = ownedAgentSlice(stateDir);
          units.set(owned, { activeState: "active", result: "success" });
          leftoverScopes(cgroupRoot, owned, ["t3code-job-1a2b3c4d.scope"]);
          memory.populated = memory.retained = true;
          expect(yield* scope.sharesAgentMemory!).toBe(false);
          const job = yield* scope.wrap({
            command: "agent",
            args: [],
            name: "job",
            survivesRestart: true,
          });
          expect(sliceOf(job)).toBe("app-t3code-agents.slice");
          expect([...watched]).toEqual([]);
        }),
      { shared: true, rejectProperty: true },
    ),
  );

  it.effect("stops watching a slice that emptied during the change", () =>
    withFakeSystemd(
      ({ scope, units, stateDir, memory, watched }) =>
        Effect.gen(function* () {
          units.set(ownedAgentSlice(stateDir), { activeState: "active", result: "success" });
          memory.retained = true;
          expect(yield* scope.sharesAgentMemory!).toBe(true);
          expect(memory.retained).toBe(false);
          expect([...watched]).toEqual(["memory.events"]);
        }),
      { shared: true },
    ),
  );

  it.effect("lets systemd unload every scope whose result nobody reads", () =>
    withFakeSystemd(
      ({ scope }) =>
        Effect.gen(function* () {
          const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
          expect(agent.args).toContain("--collect");
        }),
      { shared: true },
    ),
  );

  it.effect.each([true, false])("ends a scope by killing what is left in it (dies=%s)", (dies) =>
    withFakeSystemd(
      ({ scope, units, cgroupRoot, calls, firstKill }) =>
        Effect.gen(function* () {
          const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
          const unit = unitOf(agent);
          exitedAgent(units, cgroupRoot, agent, { populated: true, oomKills: undefined });
          if (dies)
            units.get(unit)!.onKill = () =>
              exitedAgent(units, cgroupRoot, agent, { populated: false, oomKills: undefined });
          // Only the poll delay consumes simulated time. The cgroup files are read for real.
          const clock = yield* Clock.Clock;
          const ended = yield* scope.end!(unit).pipe(
            Effect.provideService(Clock.Clock, {
              ...clock,
              sleep: (duration) =>
                Duration.toMillis(duration) === 50
                  ? TestClock.adjust(duration)
                  : clock.sleep(duration),
            }),
          );
          const kills = calls.filter(([, verb]) => verb === "kill");
          expect(kills).toContainEqual(["--user", "kill", "--signal=SIGKILL", unit]);
          if (dies) expect(kills).toHaveLength(1);
          expect(ended).toBe(dies);
        }),
      { shared: true },
    ),
  );

  it.effect("never sends a stop or a kill to a job, a pattern or another server's scope", () =>
    withFakeSystemd(
      (host) =>
        Effect.gen(function* () {
          const { scope, stateDir, calls } = host;
          const own = ownedAgentSlice(stateDir);
          const other = ownedAgentSlice(stateDir + "-other");
          const job = "t3code-job-keep.scope";
          const pattern = "t3code-*.scope";
          const foreign = "t3code-claude-other.scope";
          yield* scope.wrap({ command: "agent", args: [], name: "t" });
          for (const unit of [job, pattern, foreign]) {
            inScope(host, unit === foreign ? other : own, unit, [theAgent, devServer]);
            yield* scope.stop(unit);
            const ending = yield* Effect.forkChild(scope.end!(unit), { startImmediately: true });
            while (ending.pollUnsafe() === undefined) yield* TestClock.adjust("1 second");
            yield* Fiber.join(ending);
          }
          expect(calls.filter(([, verb]) => verb === "kill" || verb === "stop")).toEqual([]);
          expect(calls.flat()).not.toContain(pattern);
          expect(calls.flat()).not.toContain(job);
        }),
      { shared: true },
    ),
  );

  it.effect("gives up on a scope within seconds when systemd stops answering", () =>
    withFakeSystemd(
      ({ scope, calls, stall }) =>
        Effect.gen(function* () {
          const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
          stall();
          const startedAt = yield* Clock.currentTimeMillis;
          const ending = yield* Effect.forkChild(scope.end!(unitOf(agent)), {
            startImmediately: true,
          });
          while (ending.pollUnsafe() === undefined) yield* TestClock.adjust("100 millis");
          expect(yield* Fiber.join(ending)).toBe(false);
          expect((yield* Clock.currentTimeMillis) - startedAt).toBeLessThan(7_000);
          expect(
            calls.filter(([, verb, unit]) => verb === "show" && unit === unitOf(agent)).length,
          ).toBeGreaterThan(1);
          expect(calls.filter(([, verb]) => verb === "kill")).toEqual([]);
        }),
      { shared: true },
    ),
  );

  it.effect("captures the shared count at exit even when SIGCHLD arrives first", () =>
    withFakeSystemd(
      ({ scope, memory }) =>
        Effect.gen(function* () {
          const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
          memory.count++;
          yield* scope.stop(unitOf(agent), true);
          yield* TestClock.adjust("10 seconds");
          expect(yield* scope.oomKilled("a")).toBe(true);
        }),
      { shared: true },
    ),
  );

  it.effect.each([true, false])("launches through sh on PATH (systemd: %s)", (systemd) =>
    withFakeSystemd(
      ({ scope }) =>
        Effect.gen(function* () {
          const launch = yield* scope.wrap({ command: "agent", args: ["argument"], name: "t" });
          expect(launch.command).toBe(NodePath.join(NodePath.dirname(launch.args.at(-2)!), "sh"));
          expect(launch.args.slice(-2).map((arg) => NodePath.basename(arg))).toEqual([
            "agent",
            "argument",
          ]);
          expect(unitOf(launch) !== "").toBe(systemd);
        }),
      { noBinSh: true, noScopes: !systemd },
    ),
  );

  it.effect("gives a chat a larger share of a busy processor than subagents and sandboxes", () =>
    withFakeSystemd(({ scope }) =>
      Effect.gen(function* () {
        const weightOf = (threadId?: string) =>
          scope
            .wrap({ command: "agent", args: [], name: "t", threadId })
            .pipe(Effect.map(({ args }) => args.filter((arg) => arg.includes("CPUWeight="))));
        expect(yield* weightOf("chat-1")).toEqual(["--property=CPUWeight=800"]);
        for (const other of ["thread:delegated-task:one", undefined])
          expect(yield* weightOf(other)).toEqual(["--property=CPUWeight=100"]);
      }),
    ),
  );

  it.effect.each([true, false])(
    "gives a chat's agent its chat id and leaves every other launch as it was (systemd: %s)",
    (systemd) =>
      withFakeSystemd(
        ({ scope }) =>
          Effect.gen(function* () {
            const plain = yield* scope.wrap({ command: "agent", args: ["--x", "a=b"], name: "t" });
            const agent = NodePath.join(NodePath.dirname(plain.args.at(-3)!), "agent");
            const script = plain.args[1]!;
            const scoped = (launch: { readonly args: ReadonlyArray<string> }, tail: number) =>
              systemd
                ? [
                    "/run/user/1",
                    NodePath.join(NodePath.dirname(agent), "systemd-run"),
                    "--user",
                    "--scope",
                    "--quiet",
                    `--slice=${sliceOf(plain)}`,
                    `--unit=${unitOf(launch)}`,
                    ...launch.args.slice(
                      launch.args.indexOf(`--unit=${unitOf(launch)}`) + 1,
                      -tail,
                    ),
                    "--",
                  ]
                : [];
            // Without a chat: the launch from before chat ids reached Linux agents.
            expect(plain).toMatchObject({
              command: "/bin/sh",
              args: ["-c", script, "t3-agent", ...scoped(plain, 4), agent, "--x", "a=b"],
            });
            expect(plain.args.join(" ")).not.toContain("T3CODE_THREAD_ID");
            expect(sliceOf(plain).length > 0).toBe(systemd);
            // With one: the same, with `env T3CODE_THREAD_ID=<id>` in front of the agent.
            const chat = yield* scope.wrap({
              command: "agent",
              args: ["--x", "a=b"],
              name: "t",
              threadId: "chat-1",
            });
            expect(chat).toMatchObject({
              command: "/bin/sh",
              args: [
                "-c",
                script,
                "t3-agent",
                ...scoped(chat, 6),
                "/usr/bin/env",
                "T3CODE_THREAD_ID=chat-1",
                agent,
                "--x",
                "a=b",
              ],
            });
          }),
        { noScopes: !systemd },
      ),
  );

  it.effect("labels a thread from its newest scope until its next session clears it", () =>
    withFakeSystemd(({ scope, units }) =>
      Effect.gen(function* () {
        const first = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        units.set(unitOf(first), { activeState: "failed", result: "oom-kill" });
        const second = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        units.set(unitOf(second), { activeState: "active", result: "success" });
        // The older scope was OOM-killed, but the newest one is still running.
        expect(yield* scope.oomKilled("a")).toBe(false);

        units.set(unitOf(second), { activeState: "failed", result: "oom-kill" });
        expect(yield* scope.oomKilled("a")).toBe(true);
        // A retried failure reads the same, even after the failed unit is reset.
        units.delete(unitOf(second));
        expect(yield* scope.oomKilled("a")).toBe(true);

        // The next session may run without a scope, for example on Cursor.
        yield* scope.clear("a");
        expect(yield* scope.oomKilled("a")).toBe(false);
      }),
    ),
  );

  it.effect("keeps a running scope while hundreds of other threads launch", () =>
    withFakeSystemd(({ scope, units }) =>
      Effect.gen(function* () {
        const live = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "live" });
        units.set(unitOf(live), { activeState: "active", result: "success" });
        for (let index = 0; index < 600; index++) {
          yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: `other-${index}` });
        }
        units.set(unitOf(live), { activeState: "failed", result: "oom-kill" });
        expect(yield* scope.oomKilled("live")).toBe(true);
      }),
    ),
  );

  it.effect("stops agents a killed server left before the first launch", () =>
    withFakeSystemd(({ scope, units, calls, stateDir }) =>
      Effect.gen(function* () {
        units.set(ownedAgentSlice(stateDir), { activeState: "active", result: "success" });
        const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        const stops = calls.filter(([, verb]) => verb === "stop");
        expect(stops).toEqual([["--user", "stop", ownedAgentSlice(stateDir)]]);
        // Agents run in this server's own slice; terminals stay outside it.
        expect(sliceOf(agent)).toBe(ownedAgentSlice(stateDir));
        // An agent that ignores SIGTERM is killed well inside the stop's wait.
        expect(agent.args).toContain("--property=TimeoutStopSec=10s");
        const terminal = yield* scope.wrap({
          command: "agent",
          args: [],
          name: "terminal",
          survivesRestart: true,
        });
        expect(sliceOf(terminal)).toBe("app-t3code-agents.slice");
        const job = yield* scope.wrap({
          command: "agent",
          args: [],
          name: "job",
          survivesRestart: true,
        });
        expect(sliceOf(job)).toBe("app-t3code-agents.slice");
        // Only the first launch looks for leftovers.
        expect(calls.filter(([, verb]) => verb === "stop")).toHaveLength(1);
      }),
    ),
  );

  it.effect("stops a killed server's agents but not the jobs that share their slice", () =>
    withFakeSystemd(
      ({ scope, units, calls, stateDir, cgroupRoot, memory }) =>
        Effect.gen(function* () {
          const owned = ownedAgentSlice(stateDir);
          units.set(owned, { activeState: "active", result: "success" });
          memory.populated = true;
          leftoverScopes(cgroupRoot, owned, [
            "t3code-claude-1a2b3c4d.scope",
            "t3code-job-2a2b3c4d.scope",
            "t3code-mcp-3a2b3c4d.scope",
            "run-u12.scope",
          ]);
          const launch = { command: "agent", args: [], name: "claude", threadId: "a" };
          const agent = yield* scope.wrap(launch);
          const [stop, ...more] = stopsOf(calls);
          expect(more).toEqual([]);
          expect(stop?.slice(0, 2)).toEqual(["--user", "stop"]);
          expect(stop?.slice(2).toSorted()).toEqual([
            "t3code-claude-1a2b3c4d.scope",
            "t3code-mcp-3a2b3c4d.scope",
          ]);
          // Before anything new starts, and only once.
          const firstRun = calls.findIndex((args) => args.includes("--scope"));
          expect(calls.indexOf(stop!)).toBeLessThan(firstRun);
          expect(sliceOf(agent)).toBe(owned);
          yield* scope.wrap(launch);
          expect(stopsOf(calls)).toHaveLength(1);
        }),
      { shared: true },
    ),
  );

  it.effect("a busy start still stops leftover agents and keeps scopes on", () =>
    withFakeSystemd(
      ({ scope, units, calls, stateDir }) =>
        Effect.gen(function* () {
          units.set(ownedAgentSlice(stateDir), { activeState: "active", result: "success" });
          const launch = { command: "agent", args: [], name: "t", threadId: "a" };
          // Asked once: without scopes now there would be none until the server restarts.
          expect(sliceOf(yield* scope.wrap(launch))).toBe(ownedAgentSlice(stateDir));
          expect(stopsOf(calls)).toEqual([["--user", "stop", ownedAgentSlice(stateDir)]]);
        }),
      { answersAfterSeconds: 8 },
    ),
  );

  it.effect("starts agents without scopes when the user manager never answers", () =>
    withFakeSystemd(
      ({ scope, calls }) =>
        Effect.gen(function* () {
          const launch = { command: "agent", args: [], name: "t", threadId: "a" };
          expect(unitOf(yield* scope.wrap(launch))).toBe("");
          // One wait, not one for each question.
          expect(calls).toHaveLength(1);
        }),
      { answersAfterSeconds: 3_600 },
    ),
  );

  it.effect("stops leftover processes only in an active agent scope", () =>
    withFakeSystemd(({ scope, units, calls, cgroupRoot }) =>
      Effect.gen(function* () {
        const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        const unit = unitOf(agent);
        expect(agent.unit).toBe(unit);

        yield* scope.stop("session-2.scope");
        expect(calls.some((args) => args.includes("session-2.scope"))).toBe(false);
        yield* scope.stop(unit);
        exitedAgent(units, cgroupRoot, agent, { populated: false, oomKills: 0 });
        yield* scope.stop(unit);
        exitedAgent(units, cgroupRoot, agent, { populated: true, oomKills: 0 });
        units.get(unit)!.activeState = "deactivating";
        yield* scope.stop(unit);
        expect(stopsOf(calls)).toEqual([]);

        units.get(unit)!.activeState = "active";
        yield* scope.stop(unit);
        expect(stopsOf(calls)).toEqual([["--user", "stop", "--no-block", unit]]);
        expect(yield* scope.oomKilled("a")).toBe(false);
      }),
    ),
  );

  it.effect.each([true, false])(
    "cleans up an OOM exit without losing its diagnosis (OOMPolicy=%s)",
    (oomPolicy) =>
      withFakeSystemd(
        ({ scope, units, calls, cgroupRoot }) =>
          Effect.gen(function* () {
            const agent = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "t",
              threadId: "a",
            });
            const unit = unitOf(agent);
            expect(agent.args.includes("--property=OOMPolicy=continue")).toBe(oomPolicy);
            exitedAgent(units, cgroupRoot, agent, { populated: true, oomKills: 1 });
            expect(yield* scope.oomKilled("a")).toBe(false);
            yield* scope.stop(unit);
            expect(yield* scope.oomKilled("a")).toBe(false);
            yield* scope.stop(unit, true);
            expect(stopsOf(calls)).toHaveLength(2);
            units.delete(unit);
            expect(yield* scope.oomKilled("a")).toBe(true);
          }),
        { oomPolicy },
      ),
  );

  it.effect.each([
    { timestamp: "0.000000", expected: true },
    { timestamp: "60.000000", expected: false },
  ])("correlates a collected scope with the agent exit ($timestamp)", ({ timestamp, expected }) =>
    withFakeSystemd(
      ({ scope }) =>
        Effect.gen(function* () {
          const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
          yield* scope.stop(unitOf(agent), true);
          expect(yield* scope.oomKilled("a")).toBe(expected);
        }),
      { journalTimestamp: timestamp },
    ),
  );

  it.effect("reports failed daemon cleanup without failing session teardown", () => {
    const warnings: Array<unknown> = [];
    const logger = Logger.make(({ message }) => {
      warnings.push(message);
    });
    return withFakeSystemd(
      ({ scope, units, cgroupRoot }) =>
        Effect.gen(function* () {
          const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
          exitedAgent(units, cgroupRoot, agent, { populated: true, oomKills: 0 });
          yield* scope.stop(unitOf(agent));
          expect(warnings.flat()).toContain("Could not stop an exited agent's scope");
        }).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false }))),
      { stopFails: true },
    );
  });

  it.effect.each([
    { case: "with swap", swapKb: 2 * 1024 ** 2, throttled: true },
    // Without swap, MemoryHigh only throttles; MemoryMax must OOM-kill the runaway.
    { case: "without swap", swapKb: 0, throttled: false },
    { case: "when meminfo is unreadable", swapKb: undefined, throttled: true },
  ])("sets the agents slice memory limits $case", ({ swapKb, throttled }) =>
    withFakeSystemd(
      ({ scope, calls }) =>
        Effect.gen(function* () {
          yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
          const limits = agentSliceMemoryLimits(NodeOS.totalmem(), throttled);
          expect(calls.find(([, verb]) => verb === "set-property")?.slice(-2)).toEqual([
            `MemoryHigh=${limits.high}`,
            `MemoryMax=${limits.max}`,
          ]);
          expect(limits.high === "infinity").toBe(!throttled);
        }),
      { swapKb },
    ),
  );

  it.effect("leaves a quiet slice alone", () =>
    withFakeSystemd(({ scope, calls }) =>
      Effect.gen(function* () {
        yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        expect(calls.filter(([, verb]) => verb === "stop")).toEqual([]);
      }),
    ),
  );
});

describe("programsLeftBy", () => {
  const of = (...processes: ReadonlyArray<MadeUpProcess>) =>
    programsLeftBy(agentPid, [theAgent, ...processes]);

  it("keeps a dev server and all it started, also one the agent still has as its child", () => {
    const worker = { ...devServer, pid: 4_194_303, ppid: devServer.pid };
    expect(of(devServer, worker)).toEqual([devServer.pid, worker.pid]);
    expect(of({ ...devServer, ppid: agentPid })).toEqual([devServer.pid]);
    // `npm run dev | tee log`: the end of the pipe goes with it, the server itself goes on.
    expect(of(devServer, { ...worker, stdin: "pipe:[3]" })).toEqual([devServer.pid]);
  });

  it("leaves out the agent's tools and what they started", () => {
    const child = { ...devServer, pid: 4_194_303, ppid: mcpServer.pid };
    expect(of()).toEqual([]);
    expect(of(mcpServer, child)).toEqual([]);
    expect(of({ ...mcpServer, argv: ["t3", "acp-mcp-bridge"], stdin: "/dev/null" })).toEqual([]);
    const browser = { ...devServer, argv: ["chrome", "--remote-debugging-port=0"] };
    expect(of(browser, { ...child, ppid: browser.pid })).toEqual([]);
    expect(of({ ...devServer, argv: ["chrome", "http://localhost:5173"] })).toHaveLength(1);
  });

  it("recognizes Chromium's joined command lines even when the browser moved to its own scope", () => {
    for (const command of [
      "/opt/chrome --headless=new --remote-debugging-port=0 about:blank",
      "chromium --remote-debugging-pipe",
      "/opt/chrome_crashpad_handler --monitor-self",
      "chrome --type=crashpad-handler",
      "chrome --type=zygote --no-sandbox",
      "chrome --type=gpu-process",
      "chrome --type=renderer",
      "chrome --type=utility --utility-sub-type=network",
    ]) {
      expect(of({ ...devServer, argv: [command] }), command).toEqual([]);
    }
    expect(of({ ...devServer, argv: ["node", "--type=renderer-tools"] })).toEqual([devServer.pid]);
  });
});

describe("programs an idle agent leaves running", () => {
  /** An agent of chat "a" in its scope, with what else runs there. */
  const launch = (
    host: Parameters<Parameters<typeof withFakeSystemd>[0]>[0],
    others: ReadonlyArray<MadeUpProcess>,
    threadId = "a",
  ) =>
    Effect.gen(function* () {
      const unit = unitOf(
        yield* host.scope.wrap({ command: "agent", args: [], name: "claude", threadId }),
      );
      inScope(host, ownedAgentSlice(host.stateDir), unit, [theAgent, ...others]);
      yield* host.scope.trackSession!(threadId, "work");
      const handOver = (turnBeganAt = 1) =>
        host.scope.handOver!({ unit, threadId, instanceId: "work", turnBeganAt });
      return { unit, handOver };
    });

  it.effect("go on after it closes and over a restart, until the chat ends", () =>
    withFakeSystemd(
      (host) =>
        Effect.gen(function* () {
          const { scope, calls, stateDir } = host;
          const owned = ownedAgentSlice(stateDir);
          const { unit, handOver } = yield* launch(host, [devServer, mcpServer]);
          yield* handOver();
          expect(recordedIn(stateDir)).toEqual([
            {
              unit,
              invocationId,
              threadId: "a",
              instanceId: "work",
              leftAt: 0,
              closing: {
                agent: { pid: agentPid, startTime: 123 },
                programs: [{ pid: devServer.pid, startTime: 123 }],
              },
            },
          ]);
          // The agent's own exit asks for this.
          inScope(host, owned, unit, [devServer]);
          yield* scope.stop(unit);
          expect(yield* scope.goesOn!(unit)).toBe(true);
          expect(stopsOf(calls)).toEqual([]);

          host.units.set(owned, { activeState: "active", result: "success" });
          host.memory.populated = true;
          leftoverScopes(host.cgroupRoot, owned, ["t3code-claude-old.scope"]);
          const next = yield* host.restart;
          yield* next.wrap({ command: "agent", args: [], name: "claude", threadId: "a" });
          expect(stopsOf(calls)).toEqual([["--user", "stop", "t3code-claude-old.scope"]]);
          expect((yield* next.left!).map(({ threadId }) => threadId)).toEqual(["a"]);

          yield* next.endLeft!({ threadId: "b" });
          yield* next.endLeft!({ instanceIds: ["other"] });
          expect(stopsOf(calls)).toHaveLength(1);
          yield* next.endLeft!({ threadId: "a" });
          expect(stopsOf(calls).slice(1)).toEqual([["--user", "stop", "--no-block", unit]]);
          // It stays on record until systemd says that nothing runs there.
          expect(recordedIn(stateDir)).toHaveLength(1);
          inScope(host, owned, unit, []);
          yield* next.endLeft!({ instanceIds: ["work"] });
          expect(recordedIn(stateDir)).toEqual([]);
        }),
      { shared: true },
    ),
  );

  describe("when a planned restart ends the agent", () => {
    /** Claude Code's way: a child in its own group that writes into a file. */
    const command = (host: { readonly stateDir: string }): MadeUpProcess => {
      const output = NodePath.join(host.stateDir, "command.output");
      NodeFS.writeFileSync(output, "epoch 1\n");
      const [, own = ""] = NodeFS.readFileSync(`/proc/${process.pid}/stat`, "utf8").split(") ");
      return {
        pid: 4_194_307,
        ppid: agentPid,
        // Began together with this process, so it is as old.
        started: Number(own.split(" ")[19]),
        argv: ["bash", "-c", "python train.py"],
        stdin: "/dev/null",
        output,
      };
    };
    const onLinux = NodeFS.existsSync("/proc/self/stat") ? it.effect : it.effect.skip;

    onLinux("finds only commands that write into a file of their own", () =>
      withFakeSystemd(
        (host) =>
          Effect.gen(function* () {
            const train = command(host);
            const { unit } = yield* launch(host, [
              mcpServer,
              devServer,
              train,
              { ...train, pid: 4_194_308, output: "pipe:[5]" },
              { ...train, pid: 4_194_309, errors: "pipe:[5]" },
              { ...train, pid: 4_194_310, output: "/dev/null" },
              { ...train, pid: 4_194_311, output: `${train.output} (deleted)` },
              // What the command started, and one that would get the agent's own signals.
              { ...train, pid: 4_194_312, ppid: train.pid },
              { ...train, pid: 4_194_313, pgid: agentPid },
            ]);
            const found = yield* host.scope.ownOutput!(unit);
            expect(found).toEqual([
              {
                pid: train.pid,
                startTime: train.started,
                ranMs: expect.any(Number),
                commandLine: "bash -c python train.py",
                cwd: "/work",
                output: train.output,
              },
            ]);
            expect(Math.abs(found[0]!.ranMs - process.uptime() * 1_000)).toBeLessThan(5_000);
            expect(yield* host.scope.ownOutput!("t3code-claude-other.scope")).toEqual([]);
          }),
        { shared: true },
      ),
    );

    onLinux("a closing output descriptor does not cost another command its handoff", () =>
      withFakeSystemd(
        (host) =>
          Effect.gen(function* () {
            const train = command(host);
            const closing = { ...train, pid: mcpServer.pid };
            const { unit } = yield* launch(host, [train, closing]);
            NodeFS.unlinkSync(
              NodePath.join(host.cgroupRoot, "../proc", String(closing.pid), "fd/2"),
            );
            expect((yield* host.scope.ownOutput!(unit)).map(({ pid }) => pid)).toEqual([train.pid]);
          }),
        { shared: true },
      ),
    );

    onLinux("ends the agent and its tools at once, and the next server finds the command", () =>
      withFakeSystemd(
        (host) =>
          Effect.gen(function* () {
            const train = command(host);
            const { unit } = yield* launch(host, [mcpServer, train]);
            const programs = yield* host.scope.ownOutput!(unit);
            const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
            try {
              yield* host.scope.endLeaving!(unit);
              expect(kill.mock.calls).toEqual([]);
              expect(
                yield* host.scope.leave!({ unit, threadId: "a", instanceId: "work", programs }),
              ).toBe(true);
              expect(recordedIn(host.stateDir)).toHaveLength(1);
              yield* host.scope.endLeaving!(unit);
              yield* host.scope.endLeaving!(unit);
              expect(kill.mock.calls).toEqual([
                [agentPid, "SIGKILL"],
                [mcpServer.pid, "SIGKILL"],
              ]);
              inScope(host, ownedAgentSlice(host.stateDir), unit, [train]);
              yield* host.scope.stop(unit);
              expect(stopsOf(host.calls)).toEqual([]);

              const next = yield* host.restart;
              expect(yield* next.goesOn!(unit)).toBe(true);
              yield* next.endLeft!({ threadId: "a" });
              expect(stopsOf(host.calls)).toEqual([["--user", "stop", "--no-block", unit]]);
              expect(kill.mock.calls).toHaveLength(2);
            } finally {
              kill.mockRestore();
            }
          }),
        { shared: true },
      ),
    );

    for (const closed of [false, true])
      onLinux(
        `keeps enough to finish a job interrupted before the monitor journal write (closed: ${closed})`,
        () =>
          withFakeSystemd(
            (host) =>
              Effect.gen(function* () {
                const train = command(host);
                const { unit } = yield* launch(host, [train]);
                const programs = yield* host.scope.ownOutput!(unit);
                const adopting = [
                  {
                    pid: train.pid,
                    startTime: train.started!,
                    cwd: "/work",
                    output: train.output!,
                    adoptedFrom: ["train"],
                    startedAt: 1,
                    description: "Train",
                  },
                ];
                expect(
                  yield* host.scope.leave!({
                    unit,
                    threadId: "a",
                    instanceId: "work",
                    programs,
                    adopting,
                  }),
                ).toBe(true);
                const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
                try {
                  // A clean shutdown can also have lost the second write.
                  if (closed) {
                    yield* host.scope.endLeaving!(unit);
                    inScope(host, ownedAgentSlice(host.stateDir), unit, [train]);
                  }
                  const next = yield* host.restart;
                  expect(yield* next.left!).toMatchObject([{ threadId: "a", adopting }]);
                  inScope(host, ownedAgentSlice(host.stateDir), unit, [train]);
                  const again = yield* host.restart;
                  expect(yield* again.left!).toMatchObject([{ threadId: "a", adopting }]);
                  expect(kill.mock.calls).toEqual([[agentPid, "SIGKILL"]]);
                } finally {
                  kill.mockRestore();
                }
              }),
            { shared: true },
          ),
      );

    onLinux("a failed adoption never ends a previous update's jobs of the same chat", () =>
      withFakeSystemd(
        (host) =>
          Effect.gen(function* () {
            const previous = yield* launch(host, [devServer]);
            yield* previous.handOver();
            const { unit } = yield* launch(host, [command(host)]);
            const programs = yield* host.scope.ownOutput!(unit);
            expect(
              yield* host.scope.leave!({ unit, threadId: "a", instanceId: "work", programs }),
            ).toBe(true);
            yield* host.scope.endLeft!({ threadId: "a", unit });
            expect(stopsOf(host.calls)).toEqual([["--user", "stop", "--no-block", unit]]);
            expect(yield* host.scope.goesOn!(previous.unit)).toBe(true);
          }),
        { shared: true },
      ),
    );

    onLinux("when the second save fails, keeps just the command already journaled", () =>
      withFakeSystemd(
        (host) =>
          Effect.gen(function* () {
            const train = command(host);
            const dropped = { ...train, pid: mcpServer.pid };
            const { unit } = yield* launch(host, [train, dropped]);
            const programs = yield* host.scope.ownOutput!(unit);
            const owner = { unit, threadId: "a", instanceId: "work" };
            expect(yield* host.scope.leave!({ ...owner, programs })).toBe(true);
            // The first scope file was saved. A full disk prevents replacing it.
            const file = NodePath.join(host.stateDir, "left-programs.json");
            NodeFS.renameSync(file, file + ".original");
            NodeFS.mkdirSync(file);
            const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
            try {
              yield* host.scope.endLeaving!(
                unit,
                programs.filter(({ pid }) => pid === train.pid),
              );
              expect(kill.mock.calls).toEqual([
                [agentPid, "SIGKILL"],
                [dropped.pid, "SIGKILL"],
              ]);
            } finally {
              kill.mockRestore();
            }
          }),
        { shared: true },
      ),
    );

    onLinux("keeps nothing once the command has ended or its pid means something else", () =>
      withFakeSystemd(
        (host) =>
          Effect.gen(function* () {
            const train = command(host);
            const { unit } = yield* launch(host, [train]);
            const programs = yield* host.scope.ownOutput!(unit);
            const leave = host.scope.leave!({ unit, threadId: "a", instanceId: "work", programs });
            const group = ownedAgentSlice(host.stateDir);
            inScope(host, group, unit, [theAgent, { ...train, started: 789 }]);
            expect(yield* leave).toBe(false);
            inScope(host, group, unit, [theAgent]);
            expect(yield* leave).toBe(false);
            expect(recordedIn(host.stateDir)).toEqual([]);
          }),
        { shared: true },
      ),
    );
  });

  it.effect("cannot stop a later invocation of the same unit name", () =>
    withFakeSystemd(
      (host) =>
        Effect.gen(function* () {
          const { unit, handOver } = yield* launch(host, [devServer]);
          yield* handOver();
          host.units.get(unit)!.invocationId = "b".repeat(32);
          yield* host.scope.endLeft!({ threadId: "a" });
          expect(stopsOf(host.calls)).toEqual([]);
          expect(recordedIn(host.stateDir)).toEqual([]);
          expect(unit).toMatch(/^t3code-claude-[a-f0-9]{32}\.scope$/);
        }),
      { shared: true },
    ),
  );

  it.effect("a stale record does not spare a new agent's scope when it exits", () =>
    withFakeSystemd(
      (host) =>
        Effect.gen(function* () {
          const { unit, handOver } = yield* launch(host, [devServer]);
          yield* handOver();
          inScope(host, ownedAgentSlice(host.stateDir), unit, [devServer]);
          yield* host.scope.stop(unit);
          host.units.get(unit)!.invocationId = "b".repeat(32);
          expect(recordedIn(host.stateDir)).toHaveLength(1);
          yield* host.scope.stop(unit);
          expect(stopsOf(host.calls)).toEqual([["--user", "stop", "--no-block", unit]]);
          expect(recordedIn(host.stateDir)).toEqual([]);
        }),
      { shared: true },
    ),
  );

  it.effect("hands a reused scope to the new chat and ignores the previous owner's Stop", () =>
    withFakeSystemd(
      (host) =>
        Effect.gen(function* () {
          const { unit, handOver } = yield* launch(host, [devServer]);
          yield* handOver();
          const nextId = "b".repeat(32);
          host.units.get(unit)!.invocationId = nextId;
          yield* host.scope.handOver!({ unit, threadId: "b", instanceId: "work", turnBeganAt: 1 });
          yield* host.scope.endLeft!({ threadId: "a" });
          expect(recordedIn(host.stateDir)).toMatchObject([
            { unit, invocationId: nextId, threadId: "b" },
          ]);
          expect(stopsOf(host.calls)).toEqual([]);
        }),
      { shared: true },
    ),
  );

  it.effect("ends the current invocation and stops killing if the name is reused again", () =>
    withFakeSystemd(
      (host) =>
        Effect.gen(function* () {
          const { unit, handOver } = yield* launch(host, [devServer]);
          yield* handOver();
          const current = host.units.get(unit)!;
          current.invocationId = "b".repeat(32);
          const killed = yield* Deferred.make<void>();
          current.onKill = () => {
            current.invocationId = "c".repeat(32);
            Deferred.doneUnsafe(killed, Effect.void);
          };
          const ending = yield* Effect.forkChild(host.scope.end!(unit), { startImmediately: true });
          yield* Deferred.await(killed);
          yield* TestClock.adjust("50 millis");
          expect(yield* Fiber.join(ending)).toBe(true);
          expect(host.calls.filter(([, verb]) => verb === "kill")).toEqual([
            ["--user", "kill", "--signal=SIGKILL", unit],
          ]);
        }),
      { shared: true },
    ),
  );

  it.effect("an empty invocation id cannot protect an exited agent's active scope", () =>
    withFakeSystemd(
      (host) =>
        Effect.gen(function* () {
          const { unit, handOver } = yield* launch(host, [devServer]);
          yield* handOver();
          host.units.get(unit)!.invocationId = "";
          yield* host.scope.stop(unit);
          expect(stopsOf(host.calls)).toEqual([["--user", "stop", "--no-block", unit]]);
        }),
      { shared: true },
    ),
  );

  it.effect("watches a recovered program even if the first query failed", () =>
    withFakeSystemd(
      (host) =>
        Effect.gen(function* () {
          const { unit } = yield* launch(host, [devServer]);
          NodeFS.writeFileSync(
            NodePath.join(host.stateDir, "left-programs.json"),
            JSON.stringify([{ unit, invocationId, threadId: "a", instanceId: "work", leftAt: 0 }]),
          );
          host.units.get(unit)!.failNextShow = true;
          const next = yield* host.restart;
          expect(yield* next.left!).toHaveLength(1);
          yield* host.watchStarted;
          host.units.delete(unit);
          yield* host.notify("cgroup.events");
          yield* host.watchEnded;
          expect(yield* next.left!).toEqual([]);
          expect(recordedIn(host.stateDir)).toEqual([]);
        }),
      { shared: true },
    ),
  );

  it.effect(
    "notice a later exit even if the cgroup watch failed while the server was running",
    () =>
      withFakeSystemd(
        (host) =>
          Effect.gen(function* () {
            const { unit, handOver } = yield* launch(host, [devServer]);
            yield* handOver();
            inScope(host, ownedAgentSlice(host.stateDir), unit, [devServer]);
            yield* host.notify("cgroup.events", "error");
            yield* host.scope.stop(unit);
            expect(recordedIn(host.stateDir)).toHaveLength(1);
            host.units.delete(unit);
            yield* TestClock.adjust("1 minute");
            yield* host.watchEnded;
            expect(recordedIn(host.stateDir)).toEqual([]);
          }),
        { shared: true },
      ),
  );

  it.effect("forget the scope when the last program exits, even after an asynchronous Stop", () =>
    withFakeSystemd(
      (host) =>
        Effect.gen(function* () {
          const { unit, handOver } = yield* launch(host, [devServer]);
          yield* handOver();
          yield* host.scope.endLeft!({ threadId: "a" });
          expect(recordedIn(host.stateDir)).toHaveLength(1);
          expect(host.watched.has("cgroup.events")).toBe(true);
          host.units.delete(unit);
          yield* host.notify("cgroup.events");
          yield* host.watchEnded;
          expect(recordedIn(host.stateDir)).toEqual([]);
        }),
      { shared: true },
    ),
  );

  it.effect("forget an ended scope on restart even when the slice is empty", () =>
    withFakeSystemd(
      (host) =>
        Effect.gen(function* () {
          const { unit, handOver } = yield* launch(host, [devServer]);
          yield* handOver();
          host.units.delete(unit);
          const next = yield* host.restart;
          expect(yield* next.left!).toEqual([]);
          expect(recordedIn(host.stateDir)).toEqual([]);
        }),
      { shared: true },
    ),
  );

  const browser = { ...devServer, pid: 4_194_303, argv: ["chrome", "--remote-debugging-port=0"] };
  const crashpad = { ...devServer, pid: 4_194_304, argv: ["/opt/chrome/chrome_crashpad_handler"] };
  it.effect("never keep a driven browser because its crash handler has reparented", () =>
    withFakeSystemd(
      (host) =>
        Effect.gen(function* () {
          const { unit, handOver } = yield* launch(host, [browser, crashpad]);
          yield* handOver();
          expect(recordedIn(host.stateDir)).toEqual([]);
          yield* host.scope.stop(unit);
          expect(stopsOf(host.calls)).toEqual([["--user", "stop", "--no-block", unit]]);
        }),
      { shared: true },
    ),
  );

  it.effect.each([false, true])(
    "end just the agent's tools beside a dev server (crash=%s)",
    (crash) =>
      withFakeSystemd(
        (host) =>
          Effect.gen(function* () {
            const others = [devServer, browser, crashpad, mcpServer];
            const { unit, handOver } = yield* launch(host, others);
            yield* handOver();
            const worker = { ...mcpServer, pid: 4_194_305, ppid: devServer.pid };
            const detached = { ...mcpServer, pid: 4_194_306, ppid: 1 };
            const group = ownedAgentSlice(host.stateDir);
            host.memory.populated = true;
            inScope(host, group, unit, [...(crash ? [theAgent] : []), ...others, worker, detached]);
            const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
            try {
              if (crash) yield* host.restart;
              else yield* host.scope.stop(unit);
              const ended = [
                ...(crash ? [agentPid] : []),
                browser.pid,
                crashpad.pid,
                mcpServer.pid,
                detached.pid,
              ];
              expect(kill.mock.calls).toEqual(ended.map((pid) => [pid, "SIGKILL"]));
              // Later the agent's server starts a new detached worker. It belongs to that server.
              inScope(host, group, unit, [devServer, worker, { ...detached, started: 789 }]);
              const next = yield* host.restart;
              expect(yield* next.goesOn!(unit)).toBe(true);
              expect(kill.mock.calls).toHaveLength(ended.length);
              expect(stopsOf(host.calls)).toEqual([]);
            } finally {
              kill.mockRestore();
            }
          }),
        { shared: true },
      ),
  );

  it.effect("never promise a nohup server in the process group the agent closes", () =>
    withFakeSystemd(
      (host) =>
        Effect.gen(function* () {
          const { unit, handOver } = yield* launch(host, [{ ...devServer, pgid: agentPid }]);
          yield* handOver();
          expect(recordedIn(host.stateDir)).toEqual([]);
          expect(yield* host.scope.goesOn!(unit)).toBe(false);
          yield* host.scope.stop(unit);
          expect(stopsOf(host.calls)).toEqual([["--user", "stop", "--no-block", unit]]);
        }),
      { shared: true },
    ),
  );

  it.effect.each(["pipe", "socket"])(
    "keeps a detached server with a disconnected %s but ends the tool still connected to the agent",
    (kind) =>
      withFakeSystemd(
        (host) =>
          Effect.gen(function* () {
            const { handOver } = yield* launch(host, [
              // The launcher started a new session, then exited after forking the server.
              { ...devServer, pgid: 4_194_303, stdin: `${kind}:[3]` },
              { ...mcpServer, ppid: 1, stdin: `${kind}:[4]` },
            ]);
            yield* handOver();
            expect(recordedIn(host.stateDir)).toMatchObject([
              { closing: { programs: [{ pid: devServer.pid }] } },
            ]);
          }),
        {
          shared: true,
          stdinPeers: [
            { pid: devServer.pid, endpoints: [] },
            { pid: mcpServer.pid, endpoints: [`${agentPid},agent,9rw`] },
          ],
        },
      ),
  );

  it.effect.each([devServer.pid, 1])(
    "keeps a detached server when its own worker or another left program writes its stdin (parent %i)",
    (ppid) =>
      withFakeSystemd(
        (host) =>
          Effect.gen(function* () {
            const writer = { ...devServer, pid: 4_194_303, ppid, argv: ["sleep", "60"] };
            const { handOver } = yield* launch(host, [{ ...devServer, stdin: "pipe:[3]" }, writer]);
            yield* handOver();
            expect(recordedIn(host.stateDir)).toMatchObject([
              { closing: { programs: [{ pid: devServer.pid }, { pid: writer.pid }] } },
            ]);
          }),
        {
          shared: true,
          stdinPeers: [
            { pid: devServer.pid, endpoints: ["4194303,sleep,1-w", `${agentPid},agent,8r-`] },
          ],
        },
      ),
  );

  it.effect("follows stdin through a tool's worker even when the agent isn't the writer", () =>
    withFakeSystemd(
      (host) =>
        Effect.gen(function* () {
          const { handOver } = yield* launch(host, [
            { ...mcpServer, pid: 4_194_303, ppid: 1 },
            { ...devServer, pid: 4_194_304, ppid: mcpServer.pid },
            { ...mcpServer, ppid: 1 },
            devServer,
          ]);
          yield* handOver();
          expect(recordedIn(host.stateDir)).toMatchObject([
            { closing: { programs: [{ pid: devServer.pid }] } },
          ]);
        }),
      {
        shared: true,
        stdinPeers: [
          { pid: 4_194_303, endpoints: [`${devServer.pid},node,5-w`, "4194304,worker,6rw"] },
          { pid: mcpServer.pid, endpoints: [`${agentPid},agent,9rw`] },
        ],
      },
    ),
  );

  it.effect("a browser working for a dev server can feed a second detached program", () =>
    withFakeSystemd(
      (host) =>
        Effect.gen(function* () {
          const { handOver } = yield* launch(host, [
            { ...mcpServer, ppid: 1 },
            { ...browser, ppid: devServer.pid },
            devServer,
          ]);
          yield* handOver();
          expect(recordedIn(host.stateDir)).toMatchObject([
            {
              closing: {
                programs: [{ pid: mcpServer.pid }, { pid: browser.pid }, { pid: devServer.pid }],
              },
            },
          ]);
        }),
      {
        shared: true,
        stdinPeers: [{ pid: mcpServer.pid, endpoints: [`${browser.pid},chrome,1-w`] }],
      },
    ),
  );

  it.effect("keeps a reparented nohup server even without lsfd or a group of its own", () =>
    withFakeSystemd(
      (host) =>
        Effect.gen(function* () {
          const { handOver } = yield* launch(host, [
            { ...devServer, pgid: 4_194_305, stdin: "socket:[3]" },
          ]);
          yield* handOver();
          expect(recordedIn(host.stateDir)).toMatchObject([
            { closing: { programs: [{ pid: devServer.pid }] } },
          ]);
        }),
      { shared: true },
    ),
  );

  it.effect.each([false, true])(
    "keeps a server's Chromium workers across a scope boundary, including new workers (crash=%s)",
    (crash) =>
      withFakeSystemd(
        (host) =>
          Effect.gen(function* () {
            const group = ownedAgentSlice(host.stateDir);
            const renderer = {
              ...browser,
              pid: 4_194_305,
              ppid: browser.pid,
              argv: ["chrome --type=renderer"],
            };
            const { unit, handOver } = yield* launch(host, [renderer, devServer, mcpServer]);
            inScope(host, "other.slice", "browser.scope", [{ ...browser, ppid: devServer.pid }]);
            yield* handOver();
            expect(recordedIn(host.stateDir)).toMatchObject([
              { closing: { programs: [{ pid: renderer.pid }, { pid: devServer.pid }] } },
            ]);
            inScope(host, group, unit, [
              ...(crash ? [theAgent] : []),
              { ...renderer, pid: 4_194_306 },
              devServer,
              mcpServer,
            ]);
            const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
            try {
              if (crash) yield* host.restart;
              else yield* host.scope.stop(unit);
              expect(kill.mock.calls).toEqual([
                ...(crash ? [[agentPid, "SIGKILL"]] : []),
                [mcpServer.pid, "SIGKILL"],
              ]);
            } finally {
              kill.mockRestore();
            }
          }),
        { shared: true },
      ),
  );

  it.effect(
    "without peer information, keeps only an orphan in its own group with piped stdin",
    () =>
      withFakeSystemd(
        (host) =>
          Effect.gen(function* () {
            const { handOver } = yield* launch(host, [
              { ...devServer, stdin: "socket:[3]" },
              mcpServer,
              { ...mcpServer, pid: 4_194_303, ppid: 4_194_304, pgid: 4_194_304, argv: ["cat"] },
            ]);
            yield* handOver();
            expect(recordedIn(host.stateDir)).toMatchObject([
              { closing: { programs: [{ pid: devServer.pid }] } },
            ]);
          }),
        { shared: true },
      ),
  );

  it.effect("survive a restart beside a damaged entry in the file", () =>
    withFakeSystemd(
      (host) =>
        Effect.gen(function* () {
          const { unit, handOver } = yield* launch(host, [devServer]);
          yield* handOver();
          const owned = ownedAgentSlice(host.stateDir);
          inScope(host, owned, unit, [devServer]);
          host.memory.populated = true;
          const file = NodePath.join(host.stateDir, "left-programs.json");
          NodeFS.writeFileSync(
            file,
            JSON.stringify([null, ...recordedIn(host.stateDir), { unit: "*" }]),
          );
          const next = yield* host.restart;
          expect((yield* next.left!).map(({ threadId }) => threadId)).toEqual(["a"]);
          expect(yield* next.goesOn!(unit)).toBe(true);
          expect(stopsOf(host.calls)).toEqual([]);
        }),
      { shared: true },
    ),
  );

  it.effect("are nothing when only the agent's tools run, and its scope ends as before", () =>
    withFakeSystemd(
      (host) =>
        Effect.gen(function* () {
          const { unit, handOver } = yield* launch(host, [mcpServer]);
          yield* handOver();
          expect(recordedIn(host.stateDir)).toEqual([]);
          yield* host.scope.stop(unit);
          expect(stopsOf(host.calls)).toEqual([["--user", "stop", "--no-block", unit]]);
        }),
      { shared: true },
    ),
  );

  it.effect("end with it once they are all that is left of the record", () =>
    withFakeSystemd(
      (host) =>
        Effect.gen(function* () {
          const { unit, handOver } = yield* launch(host, [devServer, mcpServer]);
          yield* handOver();
          // The server ended by itself while the agent closed. A tool that hangs is no reason to stay.
          inScope(host, ownedAgentSlice(host.stateDir), unit, [mcpServer]);
          yield* host.scope.stop(unit);
          expect(stopsOf(host.calls)).toEqual([["--user", "stop", "--no-block", unit]]);
          expect(recordedIn(host.stateDir)).toEqual([]);
        }),
      { shared: true },
    ),
  );

  it.effect.each([123, 456])(
    "ends a hung agent at stop only if its pid still has its original start time (now %i)",
    (started) =>
      withFakeSystemd(
        (host) =>
          Effect.gen(function* () {
            const { unit, handOver } = yield* launch(host, [devServer, mcpServer]);
            yield* handOver();
            inScope(host, ownedAgentSlice(host.stateDir), unit, [
              { ...theAgent, started },
              devServer,
              mcpServer,
            ]);
            const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
            try {
              yield* host.scope.stop(unit);
              yield* host.scope.stop(unit);
              const ended = started === 123 ? [agentPid, mcpServer.pid] : [mcpServer.pid];
              expect(kill.mock.calls).toEqual(ended.map((pid) => [pid, "SIGKILL"]));
              expect(stopsOf(host.calls)).toEqual([]);
            } finally {
              kill.mockRestore();
            }
          }),
        { shared: true },
      ),
  );

  it.effect("end with it on an older systemd, and when the record can't be written", () =>
    Effect.gen(function* () {
      yield* withFakeSystemd((host) =>
        Effect.gen(function* () {
          const { unit, handOver } = yield* launch(host, [devServer]);
          yield* handOver();
          expect(recordedIn(host.stateDir)).toEqual([]);
          expect(yield* host.scope.goesOn!(unit)).toBe(false);
        }),
      );
      yield* withFakeSystemd(
        (host) =>
          Effect.gen(function* () {
            const { unit, handOver } = yield* launch(host, [devServer]);
            NodeFS.mkdirSync(NodePath.join(host.stateDir, "left-programs.json/in-the-way"), {
              recursive: true,
            });
            yield* handOver();
            yield* host.scope.stop(unit);
            expect(stopsOf(host.calls)).toEqual([["--user", "stop", "--no-block", unit]]);
          }),
        { shared: true },
      );
    }),
  );

  it.effect.each(["stop", "sign-out"])(
    "forgets a %s once the last affected session closes",
    (reason) =>
      withFakeSystemd(
        (host) =>
          Effect.gen(function* () {
            yield* TestClock.setTime(1_000);
            yield* Effect.scoped(
              Effect.gen(function* () {
                const old = yield* launch(host, [devServer]);
                yield* host.scope.endLeft!(
                  reason === "stop" ? { threadId: "a" } : { instanceIds: ["work"] },
                );
                yield* old.handOver(900);
                expect(recordedIn(host.stateDir)).toEqual([]);
                yield* host.scope.stop(old.unit);
              }),
            );
            // Even in the same clock tick, no record of the old owner should affect a fresh one.
            const fresh = yield* launch(host, [devServer]);
            yield* fresh.handOver(1_000);
            expect(recordedIn(host.stateDir)).toMatchObject([{ unit: fresh.unit }]);
          }),
        { shared: true },
      ),
  );

  it.effect("end when the chat is stopped before or while the agent closes", () =>
    withFakeSystemd(
      (host) =>
        Effect.gen(function* () {
          const { scope, calls, stateDir } = host;
          const first = yield* launch(host, [devServer]);
          yield* TestClock.setTime(1_000);
          yield* scope.endLeft!({ threadId: "a" });
          yield* first.handOver(500);
          expect(recordedIn(stateDir)).toEqual([]);
          yield* scope.stop(first.unit);
          expect(stopsOf(calls)).toEqual([["--user", "stop", "--no-block", first.unit]]);

          // The next turn's agent leaves its own.
          const second = yield* launch(host, [devServer]);
          yield* Effect.all([second.handOver(1_500), scope.endLeft!({ threadId: "a" })], {
            concurrency: "unbounded",
          });
          expect(stopsOf(calls).slice(1)).toEqual([["--user", "stop", "--no-block", second.unit]]);
        }),
      { shared: true },
    ),
  );

  it.effect("end on sign-out even when a closing agent has yet to hand its programs over", () =>
    withFakeSystemd(
      (host) =>
        Effect.gen(function* () {
          const { scope, calls, stateDir } = host;
          const first = yield* launch(host, [devServer]);
          yield* TestClock.setTime(1_000);
          yield* scope.endLeft!({ instanceIds: ["personal", "work"] });
          yield* first.handOver(500);
          expect(recordedIn(stateDir)).toEqual([]);
          yield* scope.stop(first.unit);
          expect(stopsOf(calls)).toEqual([["--user", "stop", "--no-block", first.unit]]);

          const second = yield* launch(host, [devServer]);
          yield* TestClock.setTime(2_000);
          yield* second.handOver(1_500);
          expect(recordedIn(stateDir)).toMatchObject([{ unit: second.unit }]);
          yield* scope.endLeft!({ instanceIds: ["work"] });
          expect(stopsOf(calls).slice(1)).toEqual([["--user", "stop", "--no-block", second.unit]]);
        }),
      { shared: true },
    ),
  );

  it.effect("leave a worker that reused the agent's pid alone at restart", () =>
    withFakeSystemd(
      (host) =>
        Effect.gen(function* () {
          const { unit, handOver } = yield* launch(host, [devServer]);
          yield* handOver();
          const worker = { ...theAgent, ppid: 1, started: 456 };
          inScope(host, ownedAgentSlice(host.stateDir), unit, [devServer, worker]);
          host.memory.populated = true;
          const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
          try {
            const next = yield* host.restart;
            expect(yield* next.goesOn!(unit)).toBe(true);
            expect(kill.mock.calls).toEqual([]);
          } finally {
            kill.mockRestore();
          }
        }),
      { shared: true },
    ),
  );

  it.effect("keep going while the agent a killed server was closing is ended at the start", () =>
    withFakeSystemd(
      (host) =>
        Effect.gen(function* () {
          const { unit, handOver } = yield* launch(host, [devServer]);
          yield* handOver();
          const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
          try {
            const owned = ownedAgentSlice(host.stateDir);
            host.units.set(owned, { activeState: "active", result: "success" });
            host.memory.populated = true;
            leftoverScopes(host.cgroupRoot, owned, []);
            const next = yield* host.restart;
            expect(kill.mock.calls).toEqual([[agentPid, "SIGKILL"]]);
            yield* next.wrap({ command: "agent", args: [], name: "claude", threadId: "a" });
            expect(kill.mock.calls).toEqual([[agentPid, "SIGKILL"]]);
          } finally {
            kill.mockRestore();
          }
          expect(stopsOf(host.calls)).toEqual([]);
          expect(recordedIn(host.stateDir)).toMatchObject([{ unit }]);
        }),
      { shared: true },
    ),
  );

  it.effect.each([
    { unit: "t3code-job-1a2b3c4d.scope", slice: undefined },
    { unit: "t3code-*.scope", slice: undefined },
    { unit: "p4-train.scope", slice: undefined },
    // The same name in the slice of another server.
    { unit: "t3code-claude-1a2b3c4d.scope", slice: "app-t3code-agents-0123456789ab.slice" },
  ])("never touch $unit, whatever the file says", ({ unit, slice }) =>
    withFakeSystemd(
      (host) =>
        Effect.gen(function* () {
          inScope(host, slice ?? ownedAgentSlice(host.stateDir), unit, [devServer]);
          NodeFS.writeFileSync(
            NodePath.join(host.stateDir, "left-programs.json"),
            JSON.stringify([
              {
                unit,
                invocationId,
                threadId: "a",
                instanceId: "work",
                leftAt: 0,
                closing: {
                  agent: { pid: agentPid, startTime: 123 },
                  programs: [{ pid: devServer.pid, startTime: 123 }],
                },
              },
            ]),
          );
          const next = yield* host.restart;
          yield* next.endLeft!({ threadId: "a" });
          expect(stopsOf(host.calls)).toEqual([]);
        }),
      { shared: true },
    ),
  );
});

describe("AgentScope on macOS", () => {
  const onMac = <A, E>(
    body: (input: {
      readonly scope: Effect.Success<typeof make>;
      readonly agent: string;
    }) => Effect.Effect<A, E>,
  ) =>
    Effect.gen(function* () {
      const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-agent-scope-"));
      const agent = NodePath.join(bin, "agent");
      NodeFS.writeFileSync(agent, "", { mode: 0o755 });
      const fileSystem = yield* FileSystem.FileSystem;
      const scope = yield* make.pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, {
          // Only the leftover-agent check runs a command; nothing is left over here.
          run: ({ command }) =>
            command === "/bin/ps"
              ? Effect.succeed({ stdout: "", stderr: "", code: 0 } as never)
              : Effect.die("macOS needs no other helper commands"),
        }),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Environment, { PATH: bin }),
        // The test may run on Linux, whose `nice` can live elsewhere.
        Effect.provideService(FileSystem.FileSystem, {
          ...fileSystem,
          exists: (path) => (path === DARWIN_NICE ? Effect.succeed(true) : fileSystem.exists(path)),
        }),
      );
      return yield* body({ scope, agent }).pipe(
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(bin, { recursive: true, force: true }))),
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-scope-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    );

  it.effect("starts agents slightly less urgent and leaves terminals alone", () =>
    onMac(({ scope, agent }) =>
      Effect.gen(function* () {
        expect(yield* scope.wrap({ command: "agent", args: ["--x"], name: "claude" })).toEqual({
          command: DARWIN_NICE,
          args: ["-n", "5", agent, "--x"],
        });
        expect(
          yield* scope.wrap({
            command: "zsh",
            args: ["-l"],
            name: "terminal",
            survivesRestart: true,
          }),
        ).toEqual({ command: "zsh", args: ["-l"] });
        // A missing binary still fails at spawn with its own name.
        expect(yield* scope.wrap({ command: "missing", args: [], name: "codex" })).toEqual({
          command: "missing",
          args: [],
        });
      }),
    ),
  );

  it.effect(
    "everything an agent starts yields, detached work included, but keeps the fast cores",
    () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) !== "darwin") return;
        const runner = yield* ProcessRunner.ProcessRunner;
        const show = "ps -o nice=,pri= -p $$";
        const read = (command: {
          readonly command: string;
          readonly args: ReadonlyArray<string>;
        }) =>
          runner.run({ ...command, timeout: "10 seconds" }).pipe(
            Effect.map(({ stdout }) => {
              const [nice = Number.NaN, priority = Number.NaN] = stdout
                .trim()
                .split(/\s+/)
                .map(Number);
              return { nice, priority };
            }),
          );
        const normal = yield* read({ command: "/bin/sh", args: ["-c", show] });
        const detached = yield* read(
          darwinAgentCommand("/bin/sh", ["-c", `nohup /bin/sh -c '${show}' 2>/dev/null & wait`]),
        );
        expect(detached.nice).toBe(normal.nice + 5);
        // A QoS clamp takes normal work from priority 31 to 20, where macOS keeps it on the efficiency
        // cores. A test run an agent started may begin lower already.
        expect(normal.priority - detached.priority).toBeLessThan(10);
      }).pipe(Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
  );
});

describe("agents a previous server left on macOS", () => {
  const thread = "T3CODE_THREAD_ID=9f58d2fe-14e2-41e8-8e7b-8b147a161031";
  const line = (pid: number, ppid: number, command: string) =>
    `${String(pid).padStart(5)} ${String(ppid).padStart(5)} ${String(pid).padStart(5)} ${command}`;

  it("stops the agent itself, never the jobs it started or the user's own Claude", () => {
    const processes = parseDarwinProcessList(
      [
        // Claude from a server that quit: adopted by launchd, still carrying its chat.
        line(
          33470,
          1,
          `/Users/me/.local/bin/claude --output-format stream-json --verbose --input-format stream-json --model claude-opus-5-5 HOME=/Users/me ${thread}`,
        ),
        // The same agent under a live server.
        line(
          74017,
          73626,
          `/Users/me/.local/bin/claude --output-format stream-json --input-format stream-json ${thread}`,
        ),
        // A training loop the agent started with nohup: same chat id, not an agent.
        line(85572, 1, `.venv/bin/python rl/loop.py --name rl2 ${thread}`),
        // A one-shot claude -p the agent detached.
        line(90001, 1, `/Users/me/.local/bin/claude -p summarize ${thread}`),
        // The user's own Claude Code, started outside SSHCode.
        line(
          90002,
          1,
          "/Users/me/.local/bin/claude --output-format stream-json --input-format stream-json HOME=/Users/me",
        ),
        line(80857, 1, `/opt/homebrew/bin/codex app-server ${thread}`),
        line(80858, 1, "/opt/homebrew/bin/codex app-server T3CODE_CODEX_APP_SERVER=1"),
        line(80859, 1, "/opt/homebrew/bin/codex app-server"),
        "garbage",
      ].join("\n"),
    );
    expect(processes.filter(isLeftoverDarwinAgent).map((process) => process.pid)).toEqual([
      33470, 80857, 80858,
    ]);
  });

  // Real time: the stand-in is this process's own child, a zombie until Node reaps it.
  it.live("stops leftovers once, before the first agent starts", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) !== "darwin") return;
      const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-agent-scope-"));
      NodeFS.writeFileSync(NodePath.join(bin, "agent"), "", { mode: 0o755 });
      // Stands in for an old Claude: its own process group, like a detached spawn.
      const leftover = NodeChildProcess.spawn("/bin/sleep", ["60"], {
        detached: true,
        stdio: "ignore",
      });
      const pid = leftover.pid!;
      const exited = new Promise<void>((resolve) => leftover.once("exit", () => resolve()));
      let listings = 0;
      const fileSystem = yield* FileSystem.FileSystem;
      const scope = yield* make.pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: ({ command }) => {
            if (command !== "/bin/ps") return Effect.die("unexpected command");
            listings += 1;
            return Effect.succeed({
              stdout: line(
                pid,
                1,
                `/Users/me/.local/bin/claude --input-format stream-json ${thread}`,
              ),
              stderr: "",
              code: 0,
            } as never);
          },
        }),
        Effect.provideService(HostProcess.Environment, { PATH: bin }),
        Effect.provideService(FileSystem.FileSystem, {
          ...fileSystem,
          exists: (path) => (path === DARWIN_NICE ? Effect.succeed(true) : fileSystem.exists(path)),
        }),
      );
      // Terminals belong to the user and don't wait for the check.
      yield* scope.wrap({ command: "zsh", args: [], name: "terminal" });
      expect(listings).toBe(0);
      yield* scope.wrap({ command: "agent", args: [], name: "claude", threadId: "t1" });
      yield* Effect.promise(() => exited);
      yield* scope.wrap({ command: "agent", args: [], name: "codex", threadId: "t2" });
      expect(listings).toBe(1);
      NodeFS.rmSync(bin, { recursive: true, force: true });
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-scope-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );

  it("detects extra live processes in a chat scope on macOS and Linux (including nohup children and SIP binaries)", () => {
    const serverPid = 90136;
    const threadId = "thread-subagent-1";
    const marker = `${CHAT_ID_ENV}=${threadId}`;
    const otherMarker = `${CHAT_ID_ENV}=thread-other`;

    // Agent alone + its own acp-mcp-bridge: safe to release.
    const cleanPs = [
      line(21416, serverPid, `/Users/me/.local/bin/devin acp HOME=/Users/me ${marker}`),
      line(
        21465,
        21416,
        `/Applications/SSHCode.app/Contents/MacOS/SSHCode /app/dist/bin.mjs acp-mcp-bridge ${marker}`,
      ),
      // Another chat's background server must not affect this chat.
      line(30001, 1, `node dev-server.js ${otherMarker}`),
    ].join("\n");
    expect(hasExtraDarwinProcessesForThread(cleanPs, threadId, serverPid)).toBe(false);

    // Detached nohup server reparented to launchd (ppid=1) carrying T3CODE_THREAD_ID: protected!
    const withNohup = [
      cleanPs,
      line(40001, 1, `/opt/homebrew/bin/node pnpm-dev-server.js ${marker}`),
    ].join("\n");
    expect(hasExtraDarwinProcessesForThread(withNohup, threadId, serverPid)).toBe(true);

    // macOS SIP binary (/bin/sleep) whose env ps -E hides, descended from the marked agent: protected!
    const withSipChild = [cleanPs, line(40002, 21416, "/bin/sleep 300")].join("\n");
    expect(hasExtraDarwinProcessesForThread(withSipChild, threadId, serverPid)).toBe(true);

    // Empty scope or missing agent root fails closed (OpenCode/Cursor safety).
    expect(hasExtraProcessesInScope([], serverPid)).toBe(true);
    expect(
      hasExtraProcessesInScope(
        [{ pid: 1009, ppid: 1, argv: ["node", "vite", "--port", "5173"] }],
        serverPid,
      ),
    ).toBe(true);
    expect(hasExtraDarwinProcessesForThread("", "thread-unmarked", serverPid)).toBe(true);
    expect(
      hasExtraDarwinProcessesForThread(
        line(1001, serverPid, "/usr/bin/opencode serve"),
        "thread-unmarked",
        serverPid,
      ),
    ).toBe(true);

    // Direct helper check for Linux cgroup process lists.
    expect(
      hasExtraProcessesInScope(
        [
          { pid: 1001, ppid: serverPid, argv: ["/usr/bin/agy", "acp"] },
          {
            pid: 1002,
            ppid: 1001,
            argv: ["/usr/bin/node", "/app/bin.mjs", "acp-mcp-bridge"],
          },
        ],
        serverPid,
      ),
    ).toBe(false);
    const launcherPid = 501;
    const launched = [
      { pid: 1001, ppid: launcherPid, argv: ["/usr/bin/agy", "acp"] },
      { pid: 1002, ppid: 1001, argv: ["/usr/bin/node", "/app/bin.mjs", "acp-mcp-bridge"] },
    ];
    expect(hasExtraProcessesInScope(launched, serverPid, launcherPid)).toBe(false);
    expect(
      hasExtraProcessesInScope(
        [...launched, { pid: 1009, ppid: 1, argv: ["node", "vite"] }],
        serverPid,
        launcherPid,
      ),
    ).toBe(true);
    expect(
      hasExtraProcessesInScope(
        [
          { pid: 1001, ppid: serverPid, argv: ["/usr/bin/claude"] },
          { pid: 1009, ppid: 1, argv: ["node", "vite", "--port", "5173"] },
        ],
        serverPid,
      ),
    ).toBe(true);
  });

  it.live("detects a real detached nohup child process on Linux via T3CODE_THREAD_ID", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) !== "linux") return;
      const threadId = `t3-nohup-test-${process.pid}`;
      const detached = NodeChildProcess.spawn(
        "/bin/sh",
        ["-c", "nohup sleep 60 >/dev/null 2>&1 & echo $!"],
        {
          env: { ...process.env, [CHAT_ID_ENV]: threadId },
          stdio: ["ignore", "pipe", "ignore"],
        },
      );
      const childPid = yield* Effect.promise(
        () =>
          new Promise<number>((resolve, reject) => {
            let stdout = "";
            detached.stdout.on("data", (chunk) => {
              stdout += String(chunk);
            });
            detached.once("error", reject);
            detached.once("exit", () => resolve(Number(stdout.trim())));
          }),
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (Number.isInteger(childPid) && childPid > 1) {
            try {
              process.kill(childPid, "SIGKILL");
            } catch {
              // Already exited.
            }
          }
        }),
      );
      const scope = yield* make.pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Environment, {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
        }),
      );
      expect(yield* scope.hasExtraLiveProcesses!(threadId)).toBe(true);
      process.kill(childPid, "SIGKILL");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-scope-nohup-" }).pipe(
          Layer.provideMerge(ProcessRunner.layer),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );

  it.live(
    "inspects Linux systemd scope cgroup.procs and detects an extra detached child in the cgroup",
    () =>
      withFakeSystemd(({ scope, units, cgroupRoot }) =>
        Effect.gen(function* () {
          if ((yield* HostProcess.Platform) !== "linux") return;
          const threadId = "thread-cgroup-extra-test";
          const launch = yield* scope.wrap({
            command: "agent",
            args: [],
            name: "claude",
            threadId,
          });
          const unit = unitOf(launch);
          const controlGroup = `/app.slice/app-t3code-agents.slice/${unit}`;
          units.set(unit, { activeState: "active", result: "success", controlGroup });
          NodeFS.mkdirSync(NodePath.join(cgroupRoot, controlGroup), { recursive: true });

          // Spawn a real direct child (ppid === process.pid) standing in for the agent itself,
          // plus a detached nohup child (ppid !== process.pid) standing in for `nohup pnpm dev &`.
          const directAgent = NodeChildProcess.spawn("/bin/sleep", ["60"], { stdio: "ignore" });
          const detachedLauncher = NodeChildProcess.spawn(
            "/bin/sh",
            ["-c", "nohup sleep 60 >/dev/null 2>&1 & echo $!"],
            { stdio: ["ignore", "pipe", "ignore"] },
          );
          const detachedPid = yield* Effect.promise(
            () =>
              new Promise<number>((resolve, reject) => {
                let out = "";
                detachedLauncher.stdout.on("data", (chunk) => {
                  out += String(chunk);
                });
                detachedLauncher.once("error", reject);
                detachedLauncher.once("exit", () => resolve(Number(out.trim())));
              }),
          );
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              try {
                directAgent.kill("SIGKILL");
              } catch {
                // Already exited.
              }
              if (Number.isInteger(detachedPid) && detachedPid > 1) {
                try {
                  process.kill(detachedPid, "SIGKILL");
                } catch {
                  // Already exited.
                }
              }
            }),
          );

          // Agent alone in cgroup.procs -> false (safe to release).
          NodeFS.writeFileSync(
            NodePath.join(cgroupRoot, controlGroup, "cgroup.procs"),
            `${directAgent.pid}\n`,
          );
          expect(yield* scope.hasExtraLiveProcesses!(threadId)).toBe(false);

          // One that ended between the list and the look at it is gone, not a reason to stay.
          NodeFS.writeFileSync(
            NodePath.join(cgroupRoot, controlGroup, "cgroup.procs"),
            `${directAgent.pid}\n999999999\n`,
          );
          expect(yield* scope.hasExtraLiveProcesses!(threadId)).toBe(false);

          // Agent + detached child in cgroup.procs (even WITHOUT T3CODE_THREAD_ID) -> true (protected!).
          NodeFS.writeFileSync(
            NodePath.join(cgroupRoot, controlGroup, "cgroup.procs"),
            `${directAgent.pid}\n${detachedPid}\n`,
          );
          expect(yield* scope.hasExtraLiveProcesses!(threadId)).toBe(true);

          // Untracked thread with no T3CODE_THREAD_ID process (OpenCode/Cursor) -> true (fail closed!).
          expect(yield* scope.hasExtraLiveProcesses!("thread-untracked-no-marker")).toBe(true);
        }).pipe(Effect.scoped),
      ),
  );

  it.effect("macOS looks for leftover agents in a process list of any usual size", () =>
    Effect.gen(function* () {
      const limits: Array<number | undefined> = [];
      const fileSystem = yield* FileSystem.FileSystem;
      const bin = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agent-scope-list-" });
      NodeFS.writeFileSync(NodePath.join(bin, "agent"), "", { mode: 0o755 });
      const scope = yield* make.pipe(
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Environment, { PATH: bin }),
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: ({ maxOutputBytes }) => {
            limits.push(maxOutputBytes);
            return Effect.succeed({ stdout: "", stderr: "", code: 0 } as never);
          },
        }),
        Effect.provideService(FileSystem.FileSystem, {
          ...fileSystem,
          exists: (path) => (path === DARWIN_NICE ? Effect.succeed(true) : fileSystem.exists(path)),
        }),
      );
      yield* scope.wrap({ command: "agent", args: [], name: "claude", threadId: "t1" });
      yield* scope.hasExtraLiveProcesses!("t1");
      // 1,500 processes with 20 KB of environment each.
      expect(limits.every((limit) => limit !== undefined && limit >= 1_500 * 20_000)).toBe(true);
      expect(limits).toHaveLength(2);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-scope-list-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect("macOS hasExtraLiveProcesses uses outputMode error so truncated ps fails closed", () =>
    Effect.gen(function* () {
      const calls: Array<string | undefined> = [];
      const scope = yield* make.pipe(
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Environment, { PATH: "/usr/bin:/bin" }),
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ProcessRunner.ProcessRunner)({
              run: (options) =>
                Effect.sync(() => {
                  calls.push(options.outputMode);
                  return {
                    code: 0 as ProcessRunner.ProcessRunOutput["code"],
                    stdout: "",
                    stderr: "",
                    timedOut: false,
                    stdoutTruncated: false,
                    stderrTruncated: false,
                    stdoutInvalidUtf8: false,
                    stderrInvalidUtf8: false,
                  };
                }),
            }),
            FileSystem.layerNoop({
              exists: (filePath) => Effect.succeed(filePath === DARWIN_NICE),
            }),
          ).pipe(
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-scope-darwin-mode-" }).pipe(
                Layer.provideMerge(NodeServices.layer),
              ),
            ),
          ),
        ),
      );
      expect(yield* scope.hasExtraLiveProcesses!("thread-darwin-empty")).toBe(true);
      expect(calls).toEqual(["error"]);
    }).pipe(Effect.scoped),
  );
});
