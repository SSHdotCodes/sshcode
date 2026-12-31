// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalRandom:off -- lock-file CLI slots and child-process boundary.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { defaultHeavySlots } from "./slots.ts";

export const MIN_HEAVY_SLOTS = 1;
export const MAX_HEAVY_SLOTS = 8;

const RETRY_MIN_MS = 900;
const RETRY_SPREAD_MS = 200;
const WAIT_NOTICE_MS = 60_000;
const CALLER_ENV = "T3_HEAVY_CALLER_ENV_B64";
/** Stage 1 answers `ready` on fd 4. One from an earlier version does not, and Node uses that fd. */
const GO_ENV = "T3_HEAVY_GO";
// oxlint-disable-next-line t3code/no-global-process-runtime -- standalone CLI process boundary; platform is fixed for the host process.
const isWindows = process.platform === "win32";
// oxlint-disable-next-line t3code/no-global-process-runtime -- standalone CLI process boundary; platform is fixed for the host process.
const isMac = process.platform === "darwin";

export interface HeavyRunResult {
  readonly exitCode: number;
  readonly waitedMs: number;
  readonly remote: boolean;
}

let heavyCommandExitCode: number | undefined;

export function setHeavyCommandExitCode(exitCode: number): void {
  heavyCommandExitCode = exitCode;
}

export function heavyCommandExitOverride(): number | undefined {
  return heavyCommandExitCode;
}

export class HeavyQueueError extends Schema.TaggedError<HeavyQueueError>()("HeavyQueueError", {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Heavy command queue failed to ${this.operation}.`;
  }
}

const realTmp = (() => {
  if (isWindows) return NodeOS.tmpdir();
  try {
    return NodeFS.realpathSync("/tmp");
  } catch {
    return "/tmp";
  }
})();

/** Machine-wide for one OS user; tests and isolated dev servers can override it. */
export function defaultHeavyQueueDir(): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : "user";
  return process.env.T3CODE_HEAVY_QUEUE_DIR ?? NodePath.join(realTmp, `t3-heavy-${uid}`);
}

function queueDirIsSafe(stateDir: string): boolean {
  try {
    const stat = NodeFS.lstatSync(stateDir);
    if (!stat.isDirectory()) return false;
    if (isWindows) return true;
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return false;
    return (stat.mode & 0o777) === 0o700;
  } catch {
    return false;
  }
}

export function ensureQueueDirSafe(stateDir: string): boolean {
  try {
    if (!NodeFS.existsSync(stateDir)) NodeFS.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  } catch {
    return false;
  }
  return queueDirIsSafe(stateDir);
}

function validSlotCount(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_HEAVY_SLOTS &&
    value <= MAX_HEAVY_SLOTS
  );
}

export interface HeavySettings {
  readonly heavySlots: number;
  readonly heavyRemote: string;
}

export function readHeavySettings(baseDir?: string): HeavySettings {
  const root = baseDir ?? process.env.T3CODE_HOME ?? NodePath.join(NodeOS.homedir(), ".sshcode");
  for (const stateSubdirectory of ["userdata", "dev"]) {
    try {
      const parsed = JSON.parse(
        NodeFS.readFileSync(NodePath.join(root, stateSubdirectory, "settings.json"), "utf8"),
      ) as { heavySlots?: unknown; heavyRemote?: unknown };
      return {
        heavySlots: validSlotCount(parsed.heavySlots) ? parsed.heavySlots : defaultHeavySlots,
        heavyRemote: typeof parsed.heavyRemote === "string" ? parsed.heavyRemote.trim() : "",
      };
    } catch {
      // Try the other state directory, then defaults.
    }
  }
  return { heavySlots: defaultHeavySlots, heavyRemote: "" };
}

function findWorktree(cwd: string): string {
  let current = NodePath.resolve(cwd);
  while (true) {
    if (NodeFS.existsSync(NodePath.join(current, ".git"))) return current;
    const parent = NodePath.dirname(current);
    if (parent === current) return NodePath.resolve(cwd);
    current = parent;
  }
}

function remoteCommand(template: string, command: ReadonlyArray<string>, cwd: string) {
  const worktree = findWorktree(cwd);
  const relativeCwd = NodePath.relative(worktree, NodePath.resolve(cwd)) || ".";
  const tokens = tokenizeCliArgs(template).map((token) =>
    token.replaceAll("{worktree}", () => worktree).replaceAll("{cwd}", () => relativeCwd),
  );
  return tokens.length === 0 ? [] : [...tokens, ...command];
}

function writeLine(write: ((bytes: Buffer) => void) | undefined, line: string) {
  const bytes = Buffer.from(`${line}\n`);
  if (write !== undefined) write(bytes);
  else process.stderr.write(bytes);
}

const signalNumber = (signal: NodeJS.Signals): number => {
  const number = NodeOS.constants.signals[signal as keyof typeof NodeOS.constants.signals];
  return typeof number === "number" ? number : 15;
};

const exitForSignal = (signal: NodeJS.Signals) => 128 + signalNumber(signal);

type ProcessOutcome =
  | {
      readonly type: "exit";
      readonly exitCode: number;
      readonly signal: NodeJS.Signals | undefined;
    }
  | { readonly type: "start-error"; readonly error: Error & { code?: string } };

function outcomeToExit(
  outcome: ProcessOutcome,
  command: ReadonlyArray<string>,
  stderr: ((bytes: Buffer) => void) | undefined,
): Effect.Effect<number, HeavyQueueError> {
  if (outcome.type === "exit") return Effect.succeed(outcome.exitCode);
  if (outcome.error.code === "ENOENT") {
    return Effect.sync(() => {
      writeLine(stderr, `t3 heavy: command not found: ${command[0]}`);
      return 127;
    });
  }
  return new HeavyQueueError({ operation: `start ${command[0]}`, cause: outcome.error });
}

function restoreLauncherEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...environment };
  const restore = (key: string) => {
    const prior = env[`T3CODE_SHIM_PRIOR_${key}`];
    const wasUnset = env[`T3CODE_SHIM_UNSET_${key}`] === "1";
    delete env[`T3CODE_SHIM_PRIOR_${key}`];
    delete env[`T3CODE_SHIM_UNSET_${key}`];
    if (prior !== undefined) env[key] = prior;
    else if (wasUnset) delete env[key];
  };
  const electronMarked =
    env.T3CODE_SHIM_PRIOR_ELECTRON_RUN_AS_NODE !== undefined ||
    env.T3CODE_SHIM_UNSET_ELECTRON_RUN_AS_NODE === "1";
  restore("ELECTRON_RUN_AS_NODE");
  restore("T3CODE_HOME");
  restore("T3CODE_CLI_PATH");
  restore("APPIMAGE_EXTRACT_AND_RUN");
  if (process.versions.electron !== undefined && !electronMarked) {
    // Old shims did not record the caller's value; Electron itself needed this variable.
    delete env.ELECTRON_RUN_AS_NODE;
  }
  delete env[CALLER_ENV];
  delete env[GO_ENV];
  return env;
}

function commandEnvironment(callerEnvironment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...restoreLauncherEnvironment(callerEnvironment), T3_HEAVY_SLOT: "1" };
}

function commandCanStart(command: string, cwd: string, environment: NodeJS.ProcessEnv): boolean {
  if (isWindows) return true;
  const executable = (candidate: string) => {
    try {
      NodeFS.accessSync(candidate, NodeFS.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  if (command.includes("/")) return executable(NodePath.resolve(cwd, command));
  for (const directory of (environment.PATH ?? "").split(NodePath.delimiter)) {
    if (directory.length > 0 && executable(NodePath.join(directory, command))) return true;
  }
  return false;
}

function createChildSignalForwarder() {
  let child: NodeChildProcess.ChildProcess | undefined;
  let pendingSignal: "SIGTERM" | "SIGHUP" | undefined;
  const forward = Object.fromEntries(
    (["SIGTERM", "SIGHUP"] as const).map((signal) => [
      signal,
      () => {
        if (child !== undefined && child.exitCode === null && child.signalCode === null) {
          try {
            child.kill(signal);
          } catch {
            // The child may have exited between the close event and this signal.
          }
        } else {
          pendingSignal ??= signal;
        }
      },
    ]),
  ) as Record<"SIGTERM" | "SIGHUP", () => void>;
  const ignoreSigint = () => {};
  process.on("SIGINT", ignoreSigint);
  for (const signal of ["SIGTERM", "SIGHUP"] as const) process.on(signal, forward[signal]);
  return {
    setChild(next: NodeChildProcess.ChildProcess) {
      child = next;
      if (pendingSignal !== undefined) {
        try {
          next.kill(pendingSignal);
        } catch {
          // The child may have exited before the pending signal was replayed.
        }
      }
    },
    cleanup() {
      for (const signal of ["SIGTERM", "SIGHUP"] as const) {
        process.removeListener(signal, forward[signal]);
      }
      process.removeListener("SIGINT", ignoreSigint);
    },
  };
}

function runOrdinaryCommand(input: {
  readonly command: ReadonlyArray<string>;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly forwarder?: ReturnType<typeof createChildSignalForwarder> | undefined;
}): Promise<ProcessOutcome> {
  return new Promise((resolve) => {
    const child = NodeChildProcess.spawn(input.command[0]!, input.command.slice(1), {
      cwd: input.cwd,
      env: input.environment,
      shell: false,
      stdio: "inherit",
    });
    const ownsForwarder = input.forwarder === undefined;
    const forwarder = input.forwarder ?? createChildSignalForwarder();
    forwarder.setChild(child);
    let finished = false;
    const finish = (outcome: ProcessOutcome) => {
      if (finished) return;
      finished = true;
      if (ownsForwarder) forwarder.cleanup();
      resolve(outcome);
    };
    child.once("error", (error) => {
      finish({ type: "start-error", error: error as Error & { code?: string } });
    });
    child.once("close", (code, signal) => {
      finish({
        type: "exit",
        exitCode: code ?? (signal !== null ? exitForSignal(signal) : 1),
        signal: signal ?? undefined,
      });
    });
  });
}

function decodeCallerEnvironment(): NodeJS.ProcessEnv {
  try {
    return JSON.parse(Buffer.from(process.env[CALLER_ENV] ?? "", "base64").toString("utf8"));
  } catch {
    return { ...process.env };
  }
}

function lockTool():
  | {
      readonly command: string;
      readonly busyCode: number;
      readonly argsBeforeFile: ReadonlyArray<string>;
    }
  | undefined {
  if (isMac && NodeFS.existsSync("/usr/bin/lockf")) {
    return { command: "/usr/bin/lockf", busyCode: 75, argsBeforeFile: ["-s", "-k", "-t", "0"] };
  }
  if (!isWindows && !isMac) {
    for (const candidate of ["/usr/bin/flock", "/bin/flock"]) {
      if (NodeFS.existsSync(candidate))
        return { command: candidate, busyCode: 75, argsBeforeFile: ["-n", "-E", "75"] };
    }
  }
  return undefined;
}

function stage2Command(command: ReadonlyArray<string>): ReadonlyArray<string> {
  const entry = process.argv[1];
  const suffix = ["heavy", "--stage2", "--", ...command];
  return entry !== undefined && entry.length > 0
    ? [process.execPath, NodePath.resolve(entry), ...suffix]
    : [process.execPath, ...suffix];
}

function prepareSlotFiles(stateDir: string, slots: number): boolean {
  try {
    for (let slot = 1; slot <= slots; slot += 1) {
      const file = NodePath.join(stateDir, `slot-${slot}`);
      if (!NodeFS.existsSync(file)) NodeFS.writeFileSync(file, "", { mode: 0o600 });
    }
    return true;
  } catch {
    return false;
  }
}

type SlotAttempt =
  | { readonly type: "acquired"; readonly exitCode: number }
  | { readonly type: "busy" }
  | { readonly type: "tool-error" }
  | { readonly type: "tool-status"; readonly exitCode: number }
  | { readonly type: "interrupted"; readonly exitCode: number };

function waitForStage1Go(): Promise<boolean> {
  if (process.env[GO_ENV] !== "1") return Promise.resolve(true);
  return new Promise((resolve) => {
    const buf = Buffer.alloc(1);
    const readOnce = () => {
      NodeFS.read(4, buf, 0, 1, null, (error, bytesRead) => {
        if (error && (error as NodeJS.ErrnoException).code === "EINTR") {
          readOnce();
          return;
        }
        try {
          NodeFS.closeSync(4);
        } catch {}
        resolve(!error && bytesRead === 1 && buf[0] === 0x67);
      });
    };
    readOnce();
  });
}

function trySlot(input: {
  readonly stateDir: string;
  readonly slot: number;
  readonly command: ReadonlyArray<string>;
  readonly cwd: string;
  readonly callerEnvironment: NodeJS.ProcessEnv;
  readonly tool: NonNullable<ReturnType<typeof lockTool>>;
  readonly interruptedSignal?: () => NodeJS.Signals | undefined;
}): Promise<SlotAttempt> {
  return new Promise((resolve) => {
    const priorSignal = input.interruptedSignal?.();
    if (priorSignal !== undefined) {
      resolve({ type: "interrupted", exitCode: exitForSignal(priorSignal) });
      return;
    }
    const slotFile = NodePath.join(input.stateDir, `slot-${input.slot}`);
    const encodedEnvironment = Buffer.from(JSON.stringify(input.callerEnvironment)).toString(
      "base64",
    );
    const child = NodeChildProcess.spawn(
      input.tool.command,
      [...input.tool.argsBeforeFile, slotFile, ...stage2Command(input.command)],
      {
        cwd: input.cwd,
        env: { ...process.env, [CALLER_ENV]: encodedEnvironment, [GO_ENV]: "1" },
        shell: false,
        stdio: ["inherit", "inherit", "inherit", "pipe", "pipe"],
      },
    );
    let ready = false;
    let stage2Pid: number | undefined;
    let reportedExitCode: number | undefined;
    let pipeClosed = false;
    let lockOutcome:
      | { readonly code: number | null; readonly signal: NodeJS.Signals | null }
      | undefined;
    let requestedSignal: NodeJS.Signals | undefined;
    let spawnError = false;
    let finished = false;
    const readyPipe = child.stdio[3];
    const goPipe = child.stdio[4] as NodeJS.WritableStream | null | undefined;
    let goSent = false;
    const sendGo = (decision: "g" | "a") => {
      if (goSent || goPipe === null || goPipe === undefined) return;
      goSent = true;
      try {
        goPipe.end(decision);
      } catch {}
    };
    goPipe?.on("error", () => {});
    const finish = (outcome: SlotAttempt) => {
      if (finished) return;
      finished = true;
      sendGo("a");
      for (const signal of ["SIGTERM", "SIGHUP"] as const) {
        process.removeListener(signal, forward[signal]);
      }
      process.removeListener("SIGINT", ignoreSigint);
      resolve(outcome);
    };
    const finishWhenPipeEnds = () => {
      if (!ready || !pipeClosed) return;
      if (reportedExitCode !== undefined) {
        finish({ type: "acquired", exitCode: reportedExitCode });
      } else if (lockOutcome !== undefined) {
        finish({
          type: "acquired",
          exitCode:
            lockOutcome.code ??
            (lockOutcome.signal !== null ? exitForSignal(lockOutcome.signal) : 1),
        });
      }
    };
    const forward = Object.fromEntries(
      (["SIGTERM", "SIGHUP"] as const).map((signal) => [
        signal,
        () => {
          requestedSignal = signal;
          if (!ready) {
            sendGo("a");
            return;
          }
          try {
            if (stage2Pid !== undefined) process.kill(stage2Pid, signal);
          } catch {
            // The child may have exited between the close event and this signal.
          }
        },
      ]),
    ) as Record<"SIGTERM" | "SIGHUP", () => void>;
    const ignoreSigint = () => {};
    process.on("SIGINT", ignoreSigint);
    for (const signal of ["SIGTERM", "SIGHUP"] as const) process.on(signal, forward[signal]);
    let pipeText = "";
    readyPipe?.on("data", (bytes: Buffer) => {
      pipeText += bytes.toString("utf8");
      let newline = pipeText.indexOf("\n");
      while (newline !== -1) {
        const line = pipeText.slice(0, newline);
        pipeText = pipeText.slice(newline + 1);
        if (!ready) {
          const match = /^ready (\d+)$/.exec(line);
          if (match !== null) {
            const abortSignal = requestedSignal ?? input.interruptedSignal?.();
            if (abortSignal !== undefined) {
              requestedSignal = abortSignal;
              sendGo("a");
            } else {
              ready = true;
              stage2Pid = Number(match[1]);
              sendGo("g");
            }
          }
        } else {
          const exitMatch = /^exit (\d+)$/.exec(line);
          const signalMatch = /^signal ([A-Z0-9]+)$/.exec(line);
          if (exitMatch !== null) reportedExitCode = Number(exitMatch[1]);
          else if (signalMatch !== null)
            reportedExitCode = exitForSignal(signalMatch[1] as NodeJS.Signals);
        }
        newline = pipeText.indexOf("\n");
      }
    });
    readyPipe?.once("close", () => {
      pipeClosed = true;
      finishWhenPipeEnds();
    });
    child.once("error", () => {
      spawnError = true;
      finish({ type: "tool-error" });
    });
    child.once("close", (code, signal) => {
      if (!ready) {
        const abortSignal = requestedSignal ?? input.interruptedSignal?.();
        if (spawnError) finish({ type: "tool-error" });
        else if (abortSignal !== undefined)
          finish({ type: "interrupted", exitCode: exitForSignal(abortSignal) });
        else if (code === input.tool.busyCode) finish({ type: "busy" });
        else
          finish({
            type: "tool-status",
            exitCode: code ?? (signal !== null ? exitForSignal(signal) : 1),
          });
        return;
      }
      lockOutcome = { code, signal };
      finishWhenPipeEnds();
    });
  });
}

const delay = (ms: number, onAbort?: (wake: () => void) => () => void) =>
  new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      unsubscribe?.();
      resolve();
    };
    const timer = setTimeout(done, ms);
    const unsubscribe = onAbort?.(done);
  });

async function runLocalSlots(input: {
  readonly command: ReadonlyArray<string>;
  readonly cwd: string;
  readonly stateDir: string;
  readonly slots: number;
  readonly callerEnvironment: NodeJS.ProcessEnv;
  readonly lockTool?: NonNullable<ReturnType<typeof lockTool>> | null | undefined;
  readonly stderr?: ((bytes: Buffer) => void) | undefined;
}): Promise<{ readonly exitCode: number; readonly waitedMs: number } | undefined> {
  if (!ensureQueueDirSafe(input.stateDir) || !prepareSlotFiles(input.stateDir, input.slots)) {
    writeLine(input.stderr, "t3 heavy: queue folder is not safe, running without a slot");
    return undefined;
  }
  const tool = input.lockTool === undefined ? lockTool() : (input.lockTool ?? undefined);
  if (tool === undefined) {
    writeLine(input.stderr, "t3 heavy: lock tool is not available, running without a slot");
    return undefined;
  }
  if (Buffer.byteLength(JSON.stringify(input.callerEnvironment), "utf8") > 96 * 1024) {
    writeLine(input.stderr, "t3 heavy: environment is too large, running without a slot");
    return undefined;
  }
  const started = Date.now();
  let waiting = false;
  let nextNotice = 0;
  let retrySignal: NodeJS.Signals | undefined;
  let wakeDelay: (() => void) | undefined;
  const recordRetrySignal = Object.fromEntries(
    (["SIGTERM", "SIGHUP"] as const).map((signal) => [
      signal,
      () => {
        retrySignal = signal;
        wakeDelay?.();
      },
    ]),
  ) as Record<"SIGTERM" | "SIGHUP", () => void>;
  for (const signal of ["SIGTERM", "SIGHUP"] as const) {
    process.on(signal, recordRetrySignal[signal]);
  }
  try {
    for (;;) {
      if (retrySignal !== undefined) {
        return { exitCode: exitForSignal(retrySignal), waitedMs: Date.now() - started };
      }
      if (!queueDirIsSafe(input.stateDir)) {
        writeLine(input.stderr, "t3 heavy: queue folder is not safe, running without a slot");
        return undefined;
      }
      for (let slot = 1; slot <= input.slots; slot += 1) {
        if (retrySignal !== undefined) {
          return { exitCode: exitForSignal(retrySignal), waitedMs: Date.now() - started };
        }
        const attempt = await trySlot({
          ...input,
          slot,
          tool,
          interruptedSignal: () => retrySignal,
        });
        if (attempt.type === "acquired") {
          return { exitCode: attempt.exitCode, waitedMs: Date.now() - started };
        }
        if (attempt.type === "interrupted") {
          return { exitCode: attempt.exitCode, waitedMs: Date.now() - started };
        }
        if (attempt.type === "tool-status") {
          return { exitCode: attempt.exitCode, waitedMs: Date.now() - started };
        }
        if (attempt.type === "tool-error") {
          writeLine(input.stderr, "t3 heavy: lock tool failed, running without a slot");
          return undefined;
        }
      }
      if (retrySignal !== undefined) {
        return { exitCode: exitForSignal(retrySignal), waitedMs: Date.now() - started };
      }
      const now = Date.now();
      if (!waiting) {
        waiting = true;
        nextNotice = now + WAIT_NOTICE_MS;
        writeLine(input.stderr, "t3 heavy: waiting for a free slot");
      } else if (now >= nextNotice) {
        nextNotice = now + WAIT_NOTICE_MS;
        writeLine(input.stderr, "t3 heavy: waiting for a free slot");
      }
      await delay(RETRY_MIN_MS + Math.floor(Math.random() * RETRY_SPREAD_MS), (wake) => {
        wakeDelay = wake;
        if (retrySignal !== undefined) wake();
        return () => {
          if (wakeDelay === wake) wakeDelay = undefined;
        };
      });
      if (retrySignal !== undefined) {
        return { exitCode: exitForSignal(retrySignal), waitedMs: Date.now() - started };
      }
    }
  } finally {
    for (const signal of ["SIGTERM", "SIGHUP"] as const) {
      process.removeListener(signal, recordRetrySignal[signal]);
    }
  }
}

export function runHeavyCommand(input: {
  readonly command: ReadonlyArray<string>;
  readonly cwd?: string | undefined;
  readonly baseDir?: string | undefined;
  readonly stateDir?: string | undefined;
  readonly slots?: number | undefined;
  readonly remote?: boolean | undefined;
  readonly remoteRunner?: string | undefined;
  readonly stage2?: boolean | undefined;
  readonly lockTool?: NonNullable<ReturnType<typeof lockTool>> | null | undefined;
  readonly environment?: NodeJS.ProcessEnv | undefined;
  readonly stderr?: ((bytes: Buffer) => void) | undefined;
}): Effect.Effect<HeavyRunResult, HeavyQueueError> {
  return Effect.uninterruptible(
    Effect.gen(function* () {
      const cwd = input.cwd ?? process.cwd();
      const callerEnvironment =
        input.stage2 === true
          ? decodeCallerEnvironment()
          : (input.environment ?? { ...process.env });
      const commandEnv = commandEnvironment(callerEnvironment);
      const runDirect = Effect.gen(function* () {
        const outcome = yield* Effect.promise(() =>
          runOrdinaryCommand({ command: input.command, cwd, environment: commandEnv }),
        );
        const exitCode = yield* outcomeToExit(outcome, input.command, input.stderr);
        return { exitCode, waitedMs: 0, remote: false } satisfies HeavyRunResult;
      });

      if (input.stage2 === true) {
        const forwarder = createChildSignalForwarder();
        try {
          try {
            NodeFS.writeSync(3, `ready ${process.pid}\n`);
          } catch {
            return { exitCode: 70, waitedMs: 0, remote: false } satisfies HeavyRunResult;
          }
          const proceed = yield* Effect.promise(waitForStage1Go);
          if (!proceed) {
            try {
              NodeFS.closeSync(3);
            } catch {}
            return { exitCode: 143, waitedMs: 0, remote: false } satisfies HeavyRunResult;
          }
          const outcome = yield* Effect.promise(() =>
            runOrdinaryCommand({ command: input.command, cwd, environment: commandEnv, forwarder }),
          );
          const exitCode = yield* outcomeToExit(outcome, input.command, input.stderr);
          try {
            if (outcome.type === "exit" && outcome.signal !== undefined) {
              NodeFS.writeSync(3, `signal ${outcome.signal}\n`);
            } else {
              NodeFS.writeSync(3, `exit ${exitCode}\n`);
            }
          } catch {
            // Stage 1 falls back to the lock tool's status when no report arrives.
          }
          try {
            NodeFS.closeSync(3);
          } catch {}
          return { exitCode, waitedMs: 0, remote: false } satisfies HeavyRunResult;
        } finally {
          forwarder.cleanup();
        }
      }

      if (process.env.T3_HEAVY_SLOT !== undefined && process.env.T3_HEAVY_SLOT !== "") {
        return yield* runDirect;
      }

      const settings = readHeavySettings(input.baseDir);
      const slots = input.slots ?? settings.heavySlots;
      const runner = input.remoteRunner ?? settings.heavyRemote;
      const stateDir = input.stateDir ?? defaultHeavyQueueDir();
      const runLocal = Effect.gen(function* () {
        if (!commandCanStart(input.command[0]!, cwd, commandEnv)) {
          yield* Effect.sync(() =>
            writeLine(input.stderr, `t3 heavy: command not found: ${input.command[0]}`),
          );
          return { exitCode: 127, waitedMs: 0, remote: false } satisfies HeavyRunResult;
        }
        const local = yield* Effect.promise(() =>
          runLocalSlots({
            command: input.command,
            cwd,
            stateDir,
            slots,
            callerEnvironment,
            lockTool: input.lockTool,
            stderr: input.stderr,
          }),
        );
        if (local === undefined) return yield* runDirect;
        return {
          exitCode: local.exitCode,
          waitedMs: local.waitedMs,
          remote: false,
        } satisfies HeavyRunResult;
      });

      if (input.remote !== true) return yield* runLocal;
      if (runner.length === 0) {
        yield* Effect.sync(() =>
          writeLine(input.stderr, "no remote runner configured; using a local slot"),
        );
        return yield* runLocal;
      }
      const command = remoteCommand(runner, input.command, cwd);
      if (command.length === 0) {
        yield* Effect.sync(() =>
          writeLine(input.stderr, "remote runner is empty; using a local slot"),
        );
        return yield* runLocal;
      }
      const outcome = yield* Effect.promise(() =>
        runOrdinaryCommand({ command, cwd, environment: commandEnv }),
      );
      if (outcome.type === "start-error") {
        yield* Effect.sync(() =>
          writeLine(input.stderr, "remote runner failed to start; using a local slot"),
        );
        return yield* runLocal;
      }
      return { exitCode: outcome.exitCode, waitedMs: 0, remote: true } satisfies HeavyRunResult;
    }).pipe(
      Effect.tap((result) =>
        Effect.sync(() => {
          setHeavyCommandExitCode(result.exitCode);
        }),
      ),
    ),
  );
}
