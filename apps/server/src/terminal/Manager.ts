/**
 * TerminalManager - Terminal session orchestration service interface.
 *
 * Owns terminal lifecycle operations, output fanout, and session state
 * transitions for thread-scoped terminals.
 *
 * @module TerminalManager
 */
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";
import { resolveDeepestRealPath } from "../workspace/WorkspaceScope.ts";
import {
  DEFAULT_TERMINAL_ID,
  DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
  retainedTerminalHistory,
  TerminalCwdError,
  TerminalCwdNotDirectoryError,
  TerminalCwdNotFoundError,
  TerminalCwdStatError,
  TerminalError,
  TerminalHistoryError,
  TerminalNotRunningError,
  TerminalProviderInstanceNotFoundError,
  TerminalProviderEnvironmentError,
  TerminalResizeError,
  TerminalSessionLookupError,
  TerminalWriteError,
  type TerminalAttachInput,
  type TerminalAttachStreamEvent,
  type TerminalClearInput,
  type TerminalCloseInput,
  type TerminalEvent,
  type TerminalMetadataStreamEvent,
  type TerminalOpenInput,
  type TerminalObserveInput,
  type TerminalResizeInput,
  type ResourceMonitorProcessTableEntry,
  type TerminalRestartInput,
  type TerminalSessionSnapshot,
  type TerminalSessionStatus,
  type TerminalSummary,
  type TerminalWriteInput,
  ClaudeSettings,
  CodexSettings,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { makeKeyedCoalescingWorker } from "@t3tools/shared/KeyedCoalescingWorker";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { mergePathEntries } from "@t3tools/shared/shell";

import { acpRegistryManagedBinaryDirectories } from "@t3tools/provider-acp-registry/server";
import { getTerminalLabel } from "@t3tools/shared/terminalLabels";
import { TERMINAL_SIZE_MARK, terminalModesAfter } from "@t3tools/shared/terminalModes";
import * as DateTime from "effect/DateTime";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SynchronizedRef from "effect/SynchronizedRef";

import * as ServerConfig from "../config.ts";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { resolveManagedCodexHomeLayout } from "../provider/CodexManagedHome.ts";
import {
  CODEX_SQLITE_RECOVERY_GUIDANCE,
  inspectCodexShadowSqlite,
  mergeCodexEnvironment,
  resolveCodexHomeLayout,
  withCodexSqliteHome,
} from "../provider/Drivers/CodexHomeLayout.ts";
import { makeClaudeEnvironment } from "../provider/Drivers/ClaudeHome.ts";
import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  increment,
  terminalRestartsTotal,
  terminalSessionsTotal,
} from "../observability/Metrics.ts";
import { expandHomeVariable } from "@t3tools/provider-core/server/pathExpansion";
import * as ProcessRunner from "../processRunner.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as NativeTelemetryClient from "../resourceTelemetry/NativeTelemetryClient.ts";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";

export {
  TerminalCwdError,
  TerminalCwdNotDirectoryError,
  TerminalCwdNotFoundError,
  TerminalCwdStatError,
  TerminalError,
  TerminalHistoryError,
  TerminalNotRunningError,
  TerminalProviderInstanceNotFoundError,
  TerminalProviderEnvironmentError,
  TerminalResizeError,
  TerminalSessionLookupError,
  TerminalWriteError,
};

const DEFAULT_HISTORY_LINE_LIMIT = 5_000;
const DEFAULT_HISTORY_BYTE_LIMIT = 8 * 1024 * 1024;
const INACTIVE_HISTORY_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
const MAX_HISTORY_CHUNK_LENGTH = 16 * 1024;
const DEFAULT_PERSIST_DEBOUNCE_MS = 250;
const MAX_CONCURRENT_HISTORY_SAVES = 32;
/** Up to this size a history file is written whole each time; above it, new output is added to its end. */
const WHOLE_HISTORY_WRITE_BYTES = 64 * 1024;
const DEFAULT_SUBPROCESS_POLL_INTERVAL_MS = 1_000;
const MAX_SUBPROCESS_POLL_INTERVAL_MS = 60_000;
const DEFAULT_PROCESS_KILL_GRACE_MS = 1_000;
const DEFAULT_MAX_RETAINED_INACTIVE_SESSIONS = 128;
const DEFAULT_OPEN_COLS = 120;
const DEFAULT_OPEN_ROWS = 30;
// The tmux/screen/Zellij keys name the multiplexer pane that launched the server,
// so inheriting them points multiplexer-aware tools at that unrelated pane.
const TERMINAL_ENV_BLOCKLIST = new Set([
  "PORT",
  // Meant for the background service's own server; another one that inherits it refuses to start.
  "T3_SERVICE_LAUNCHER_CONTEXT",
  "ELECTRON_RENDERER_PORT",
  "ELECTRON_RUN_AS_NODE",
  "TMUX",
  "TMUX_PANE",
  "STY",
  "WINDOW",
  "ZELLIJ",
  "ZELLIJ_SESSION_NAME",
  "ZELLIJ_PANE_ID",
  // Name the terminal app the server was started from. Prompts and programs then use what only
  // that app understands: under Warp's name, Oh My Posh breaks each line it draws.
  "TERM_PROGRAM",
  "TERM_PROGRAM_VERSION",
  "TERM_SESSION_ID",
  "ITERM_SESSION_ID",
  "ITERM_PROFILE",
  "LC_TERMINAL",
  "LC_TERMINAL_VERSION",
  "WT_SESSION",
  "WT_PROFILE_ID",
  "VTE_VERSION",
  "KITTY_WINDOW_ID",
  "WEZTERM_PANE",
  "KONSOLE_VERSION",
]);
const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
const MAX_TERMINAL_LABEL_LENGTH = 128;
const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);
const decodeCodexSettings = Schema.decodeUnknownOption(CodexSettings);

class TerminalSubprocessCheckError extends Schema.TaggedError<TerminalSubprocessCheckError>()(
  "TerminalSubprocessCheckError",
  {
    cause: Schema.optional(Schema.Defect()),
    command: Schema.Literals(["powershell", "ps", "resource-monitor"]),
    exitCode: Schema.optional(Schema.NullOr(Schema.Number)),
    timedOut: Schema.optional(Schema.Boolean),
    stdoutTruncated: Schema.optional(Schema.Boolean),
  },
) {
  override get message(): string {
    const details = [
      this.exitCode !== undefined && this.exitCode !== null ? `exit code ${this.exitCode}` : null,
      this.timedOut ? "timed out" : null,
      this.stdoutTruncated ? "output truncated" : null,
    ]
      .filter((detail) => detail !== null)
      .join(", ");
    return `Failed to inspect terminal subprocesses with ${this.command}${details.length > 0 ? ` (${details})` : ""}`;
  }
}

class TerminalProcessSignalError extends Schema.TaggedError<TerminalProcessSignalError>()(
  "TerminalProcessSignalError",
  {
    cause: Schema.optional(Schema.Defect()),
    signal: Schema.Literals(["SIGHUP", "SIGKILL"]),
    terminalPid: Schema.Number,
  },
) {
  override get message(): string {
    return `Failed to send ${this.signal} to terminal process ${this.terminalPid}`;
  }
}

/** Only an authorized terminal request supplies checkout recovery. */
export class TerminalCwdRecovery extends Context.Reference<
  (error: TerminalCwdNotFoundError) => Effect.Effect<void, TerminalCwdNotFoundError>
>("t3/terminal/Manager/TerminalCwdRecovery", {
  defaultValue: () => (error) => Effect.fail(error),
}) {}

/**
 * TerminalManager - Service tag for terminal session orchestration.
 */
export class TerminalManager extends Context.Service<
  TerminalManager,
  {
    /**
     * Open or attach to a terminal session.
     *
     * Reuses an existing session for the same thread/terminal id and restores
     * persisted history on first open.
     */
    readonly open: (
      input: TerminalOpenInput,
    ) => Effect.Effect<TerminalSessionSnapshot, TerminalError>;

    /**
     * Attach to a terminal and stream its initial snapshot followed by live events.
     *
     * Returns an unsubscribe function.
     */
    readonly attachStream: (
      input: TerminalAttachInput,
      listener: (event: TerminalAttachStreamEvent) => Effect.Effect<void>,
    ) => Effect.Effect<() => void, TerminalError>;

    /** Observe an existing session without starting or changing its process. */
    readonly observeStream: (
      input: TerminalObserveInput,
      listener: (event: TerminalAttachStreamEvent) => Effect.Effect<void>,
    ) => Effect.Effect<() => void, TerminalError>;

    /** Hands `read` the terminal as it is now, or null when it is closed. No event runs in between. */
    readonly current: <A>(
      input: TerminalObserveInput,
      read: (terminal: TerminalSessionSnapshot | null) => A,
    ) => Effect.Effect<A>;

    /**
     * Write input bytes to a terminal session.
     */
    readonly write: (input: TerminalWriteInput) => Effect.Effect<void, TerminalError>;

    /**
     * Resize the PTY backing a terminal session.
     */
    readonly resize: (input: TerminalResizeInput) => Effect.Effect<void, TerminalError>;

    /**
     * Clear terminal output history.
     */
    readonly clear: (input: TerminalClearInput) => Effect.Effect<void, TerminalError>;

    /**
     * Restart a terminal session in place.
     *
     * Always resets history before spawning the new process.
     */
    readonly restart: (
      input: TerminalRestartInput,
    ) => Effect.Effect<TerminalSessionSnapshot, TerminalError>;

    /**
     * Close an active terminal session.
     *
     * When `terminalId` is omitted, closes all sessions for the thread.
     */
    readonly close: (input: TerminalCloseInput) => Effect.Effect<void, TerminalError>;

    /**
     * Close a thread's terminals that wait at an idle shell prompt. A terminal
     * that runs a command stays open. When `terminalId` is set, only that
     * terminal is considered. Used when a thread settles and when a setup
     * script finishes.
     */
    readonly closeIdle: (input: {
      readonly threadId: string;
      readonly terminalId?: string;
    }) => Effect.Effect<void>;

    /**
     * Subscribe to terminal runtime events with a direct callback.
     *
     * Returns an unsubscribe function.
     */
    readonly subscribe: (
      listener: (event: TerminalEvent) => Effect.Effect<void>,
    ) => Effect.Effect<() => void>;

    /**
     * Subscribe to lightweight terminal metadata with an initial full snapshot.
     *
     * Returns an unsubscribe function.
     */
    /** A terminal still running a command. */
    readonly hasBusyTerminal?: Effect.Effect<boolean>;
    readonly hasRunningThreadCommand?: (threadId: string) => Effect.Effect<boolean>;
    /** A live terminal can still write files under this workspace. */
    readonly hasOpenInWorkspace?: (directory: string) => Effect.Effect<boolean>;
    readonly subscribeMetadata: (
      listener: (event: TerminalMetadataStreamEvent) => Effect.Effect<void>,
    ) => Effect.Effect<() => void>;
    /** Hears the terminal's folder once a typed command is done, also one too short to be seen. */
    readonly subscribeCommandEnd?: (
      listener: (cwd: string) => Effect.Effect<void>,
    ) => Effect.Effect<() => void>;
  }
>()("t3/terminal/Manager/TerminalManager") {}

interface TerminalSubprocessInspectResult {
  readonly hasRunningSubprocess: boolean;
  readonly childCommand: string | null;
  readonly processIds: ReadonlyArray<number>;
}

interface TerminalSubprocessInspector {
  (
    terminalPid: number,
  ): Effect.Effect<TerminalSubprocessInspectResult, TerminalSubprocessCheckError>;
}

const MAX_SIZE_MARK_LENGTH = "\x1b]7770;1000;1000\x07".length;
const sizeMarks = new RegExp(TERMINAL_SIZE_MARK.source, "g");
const sizeMark = (cols: number, rows: number) => `\x1b]7770;${cols};${rows}\x07`;

// Only the server may write a size. A program's own OSC 7770 becomes 7771, which means nothing to a
// terminal. Taking marks out instead could join what stood around them into a new one.
// eslint-disable-next-line no-control-regex -- The beginning of OSC 7770 in program output.
const PROGRAM_SIZE_MARK = /\x1b\]7770;/g;
// eslint-disable-next-line no-control-regex -- Only its first bytes at the packet boundary wait.
const SIZE_MARK_PREFIX = /\x1b(?:\](?:7{0,3}|7770)?)?$/;

function neutralizeProgramSizeMark(prefix: string, text: string) {
  if (!prefix && !text.includes("\x1b")) return { out: text, prefix: "" };
  const combined = (prefix + text).replace(PROGRAM_SIZE_MARK, "\x1b]7771;");
  const nextPrefix = SIZE_MARK_PREFIX.exec(combined.slice(-6))?.[0] ?? "";
  return nextPrefix
    ? { out: combined.slice(0, -nextPrefix.length), prefix: nextPrefix }
    : { out: combined, prefix: "" };
}

type PendingTerminalState = {
  control: string;
  size: string;
  historyMark: string;
  fallbackMark: string;
};

const emptyPending = (): PendingTerminalState => ({
  control: "",
  size: "",
  historyMark: "",
  fallbackMark: "",
});

export interface ShellCandidate {
  shell: string;
  args?: string[];
}

export interface TerminalStartInput extends TerminalOpenInput {
  cols: number;
  rows: number;
}

interface TerminalSessionState {
  threadId: string;
  terminalId: string;
  cwd: string;
  worktreePath: string | null;
  status: TerminalSessionStatus;
  startError?: Extract<TerminalEvent, { type: "error" }>;
  pid: number | null;
  shellId?: string;
  history: BoundedTerminalHistory;
  pending: PendingTerminalState;
  pendingProcessEvents: Array<PendingProcessEvent>;
  pendingProcessEventIndex: number;
  processEventDrainRunning: boolean;
  exitCode: number | null;
  exitSignal: number | null;
  updatedAt: string;
  eventSequence: number;
  /** Counts writes, so closeIdle can see input that has not echoed yet. */
  inputCount: number;
  /** Set by Enter: "new" until the next activity check, cleared when that command is done. */
  enteredCommand: "new" | "seen" | null;
  cols: number;
  rows: number;
  process: PtyAdapter.PtyProcess | null;
  unsubscribeData: (() => void) | null;
  unsubscribeExit: (() => void) | null;
  hasRunningSubprocess: boolean;
  /** Normalized child command name when `hasRunningSubprocess`; cleared when idle. */
  childCommandLabel: string | null;
  runtimeEnv: Record<string, string> | null;
}

interface PersistHistoryRequest {
  history: BoundedTerminalHistory;
  immediate: boolean;
}

type PendingProcessEvent =
  | { type: "output" | "size"; data: string }
  | { type: "exit"; event: PtyAdapter.PtyExitEvent };

type DrainProcessEventAction =
  | { type: "deferred" }
  | { type: "idle" }
  | {
      type: "output";
      threadId: string;
      terminalId: string;
      sequence: number;
      history: BoundedTerminalHistory | null;
      fallbackData: string | undefined;
      data: string;
    }
  | {
      type: "exit";
      process: PtyAdapter.PtyProcess | null;
      threadId: string;
      terminalId: string;
      sequence: number;
      exitCode: number | null;
      exitSignal: number | null;
    };

interface TerminalManagerState {
  sessions: Map<string, TerminalSessionState>;
  killFibers: Map<PtyAdapter.PtyProcess, Fiber.Fiber<void, never>>;
}

function truncateTerminalWireLabel(value: string): string {
  if (value.length <= MAX_TERMINAL_LABEL_LENGTH) return value;
  return value.slice(0, MAX_TERMINAL_LABEL_LENGTH).replace(/\p{Surrogate}$/u, "");
}

function normalizeChildCommandName(raw: string, platform: NodeJS.Platform): string | null {
  let trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (
    (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
    (trimmed.startsWith("(") && trimmed.endsWith(")"))
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  const firstToken = (trimmed.split(/\s+/)[0] ?? trimmed).trim();
  if (firstToken.length === 0) return null;
  const separators = platform === "win32" ? /[\\/]/ : /\//;
  const base = firstToken.split(separators).at(-1) ?? firstToken;
  const withoutExe =
    platform === "win32" && base.toLowerCase().endsWith(".exe") ? base.slice(0, -4) : base;
  return withoutExe.length > 0 ? withoutExe : null;
}

function terminalWireLabel(session: TerminalSessionState): string {
  if (session.hasRunningSubprocess && session.childCommandLabel) {
    const trimmed = session.childCommandLabel.trim();
    if (trimmed.length > 0) {
      return truncateTerminalWireLabel(trimmed);
    }
  }
  return truncateTerminalWireLabel(getTerminalLabel(session.terminalId));
}

function snapshot(
  session: TerminalSessionState,
  maxHistoryBytes?: number,
): TerminalSessionSnapshot {
  return {
    threadId: session.threadId,
    terminalId: session.terminalId,
    cwd: session.cwd,
    worktreePath: session.worktreePath,
    status: session.status,
    pid: session.pid,
    shellId: session.shellId,
    // Half a sequence is here already and its rest comes as output; alone, that would show as text.
    history:
      maxHistoryBytes === undefined
        ? session.history.replay() + session.pending.control
        : session.history.replayTail(maxHistoryBytes, session.pending.control),
    exitCode: session.exitCode,
    exitSignal: session.exitSignal,
    label: terminalWireLabel(session),
    updatedAt: session.updatedAt,
    sequence: session.eventSequence,
  };
}

function summary(session: TerminalSessionState): TerminalSummary {
  return {
    threadId: session.threadId,
    terminalId: session.terminalId,
    cwd: session.cwd,
    worktreePath: session.worktreePath,
    status: session.status,
    pid: session.pid,
    shellId: session.shellId,
    exitCode: session.exitCode,
    exitSignal: session.exitSignal,
    hasRunningSubprocess: session.hasRunningSubprocess,
    label: terminalWireLabel(session),
    updatedAt: session.updatedAt,
  };
}

function shouldPublishTerminalMetadataEvent(event: TerminalEvent): boolean {
  switch (event.type) {
    case "started":
    case "restarted":
    case "exited":
    case "closed":
    case "error":
    case "activity":
      return true;
    case "output":
    case "cleared":
      return false;
  }
}

function terminalEventToAttachEvent(event: TerminalEvent): TerminalAttachStreamEvent | null {
  switch (event.type) {
    case "started":
      return {
        type: "snapshot",
        snapshot: event.snapshot,
      };
    case "output":
    case "exited":
    case "closed":
    case "error":
    case "cleared":
    case "restarted":
    case "activity":
      return event;
  }
}

function isDuplicateAttachSnapshotEvent(
  event: TerminalEvent,
  initialSnapshot: TerminalSessionSnapshot,
) {
  return typeof event.sequence === "number" && typeof initialSnapshot.sequence === "number"
    ? event.sequence <= initialSnapshot.sequence
    : event.type === "started" &&
        event.snapshot.threadId === initialSnapshot.threadId &&
        event.snapshot.terminalId === initialSnapshot.terminalId &&
        event.snapshot.updatedAt <= initialSnapshot.updatedAt;
}

function advanceEventSequence(session: TerminalSessionState): {
  readonly updatedAt: string;
  readonly sequence: number;
} {
  const updatedAt = DateTime.formatIso(DateTime.nowUnsafe());
  session.eventSequence += 1;
  session.updatedAt = updatedAt;
  return { updatedAt, sequence: session.eventSequence };
}

function cleanupProcessHandles(session: TerminalSessionState): void {
  session.unsubscribeData?.();
  session.unsubscribeData = null;
  session.unsubscribeExit?.();
  session.unsubscribeExit = null;
}

function enqueueProcessEvent(
  session: TerminalSessionState,
  expectedProcess: PtyAdapter.PtyProcess,
  event: PendingProcessEvent,
): boolean {
  if (session.process !== expectedProcess || session.status !== "running") {
    return false;
  }

  session.pendingProcessEvents.push(event);
  if (session.processEventDrainRunning) {
    return false;
  }

  session.processEventDrainRunning = true;
  return true;
}

function defaultShellResolver(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string {
  if (platform === "win32") {
    return "pwsh.exe";
  }
  return env.SHELL ?? "bash";
}

function normalizeShellCommand(
  value: string | undefined,
  platform: NodeJS.Platform,
): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;

  if (platform === "win32") {
    return trimmed;
  }

  const firstToken = trimmed.split(/\s+/g)[0]?.trim();
  if (!firstToken) return null;
  return firstToken.replace(/^['"]|['"]$/g, "");
}

function basenameForPlatform(command: string, platform: NodeJS.Platform): string {
  const parts = command
    .split(platform === "win32" ? /[\\/]+/ : /\/+/)
    .filter((part) => part.length > 0);
  return parts.at(-1) ?? command;
}

function joinWindowsPath(...parts: ReadonlyArray<string>): string {
  return parts
    .map((part, index) => {
      if (index === 0) return part.replace(/[\\/]+$/g, "");
      return part.replace(/^[\\/]+|[\\/]+$/g, "");
    })
    .filter((part) => part.length > 0)
    .join("\\");
}

function shellCandidateFromCommand(
  command: string | null,
  platform: NodeJS.Platform,
): ShellCandidate | null {
  if (!command || command.length === 0) return null;
  const shellName = basenameForPlatform(command, platform).toLowerCase();
  if (platform === "win32" && (shellName === "pwsh.exe" || shellName === "powershell.exe")) {
    return { shell: command, args: ["-NoLogo"] };
  }
  if (platform !== "win32" && shellName === "zsh") {
    return { shell: command, args: ["-o", "nopromptsp"] };
  }
  return { shell: command };
}

function windowsSystemRoot(env: NodeJS.ProcessEnv): string {
  return env.SystemRoot?.trim() || env.windir?.trim() || "C:\\Windows";
}

function windowsPowerShellPath(env: NodeJS.ProcessEnv): string {
  return joinWindowsPath(
    windowsSystemRoot(env),
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
}

function windowsCmdPath(env: NodeJS.ProcessEnv): string {
  return joinWindowsPath(windowsSystemRoot(env), "System32", "cmd.exe");
}

function formatShellCandidate(candidate: ShellCandidate): string {
  if (!candidate.args || candidate.args.length === 0) return candidate.shell;
  return `${candidate.shell} ${candidate.args.join(" ")}`;
}

function uniqueShellCandidates(candidates: Array<ShellCandidate | null>): ShellCandidate[] {
  const seen = new Set<string>();
  const ordered: ShellCandidate[] = [];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const key = formatShellCandidate(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    ordered.push(candidate);
  }
  return ordered;
}

function resolveShellCandidates(
  shellResolver: () => string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): ShellCandidate[] {
  const requested = shellCandidateFromCommand(
    normalizeShellCommand(shellResolver(), platform),
    platform,
  );

  if (platform === "win32") {
    return uniqueShellCandidates([
      requested,
      shellCandidateFromCommand("pwsh.exe", platform),
      shellCandidateFromCommand(windowsPowerShellPath(env), platform),
      shellCandidateFromCommand("powershell.exe", platform),
      shellCandidateFromCommand(env.ComSpec ?? null, platform),
      shellCandidateFromCommand(windowsCmdPath(env), platform),
      shellCandidateFromCommand("cmd.exe", platform),
    ]);
  }

  return uniqueShellCandidates([
    requested,
    shellCandidateFromCommand(normalizeShellCommand(env.SHELL, platform), platform),
    shellCandidateFromCommand("/bin/zsh", platform),
    shellCandidateFromCommand("/bin/bash", platform),
    shellCandidateFromCommand("/bin/sh", platform),
    shellCandidateFromCommand("zsh", platform),
    shellCandidateFromCommand("bash", platform),
    shellCandidateFromCommand("sh", platform),
  ]);
}

function isRetryableShellSpawnError(error: PtyAdapter.PtySpawnError): boolean {
  const queue: unknown[] = [error];
  const seen = new Set<unknown>();
  const messages: string[] = [];

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || seen.has(current)) {
      continue;
    }
    seen.add(current);

    if (typeof current === "string") {
      messages.push(current);
      continue;
    }

    if (current instanceof Error) {
      messages.push(current.message);
      if (current.cause) {
        queue.push(current.cause);
      }
      continue;
    }

    if (typeof current === "object") {
      const value = current as { message?: unknown; cause?: unknown };
      if (typeof value.message === "string") {
        messages.push(value.message);
      }
      if (value.cause) {
        queue.push(value.cause);
      }
    }
  }

  const message = messages.join(" ").toLowerCase();
  return (
    message.includes("posix_spawnp failed") ||
    message.includes("enoent") ||
    message.includes("not found") ||
    message.includes("file not found") ||
    message.includes("no such file")
  );
}

interface TerminalProcessTableSnapshot {
  readonly childrenByParent: ReadonlyMap<number, ReadonlyArray<number>>;
  readonly commandById: ReadonlyMap<number, string>;
}

export function subprocessSnapshotPollDelayMs(
  pollIntervalMs: number,
  failureCount: number,
): number {
  return Math.min(pollIntervalMs * 2 ** failureCount, MAX_SUBPROCESS_POLL_INTERVAL_MS);
}

function parsePosixProcessTable(stdout: string): TerminalProcessTableSnapshot {
  const childrenByParent = new Map<number, number[]>();
  const commandById = new Map<number, string>();
  for (const line of stdout.split(/\r?\n/g)) {
    // `comm=` is the final column and may itself contain spaces, so only the
    // first two tokens are structural.
    const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
    commandById.set(pid, (match[3] ?? "").trim());
    const children = childrenByParent.get(ppid) ?? [];
    children.push(pid);
    childrenByParent.set(ppid, children);
  }
  return { childrenByParent, commandById };
}

function processTableSnapshotFromProcesses(
  processes: ReadonlyArray<ResourceMonitorProcessTableEntry>,
): TerminalProcessTableSnapshot {
  const childrenByParent = new Map<number, number[]>();
  const commandById = new Map<number, string>();
  for (const process of processes) {
    const { pid, ppid: parentPid, name } = process;
    if (!Number.isInteger(pid) || !Number.isInteger(parentPid)) continue;
    commandById.set(pid, name.trim());
    const children = childrenByParent.get(parentPid) ?? [];
    children.push(pid);
    childrenByParent.set(parentPid, children);
  }
  return { childrenByParent, commandById };
}

function deriveSubprocessInspectResult(
  snapshot: TerminalProcessTableSnapshot,
  terminalPid: number,
  platform: NodeJS.Platform,
): TerminalSubprocessInspectResult {
  const commandName = (pid: number) =>
    normalizeChildCommandName(snapshot.commandById.get(pid) ?? "", platform);
  const shellName = commandName(terminalPid);
  // Async prompt themes fork the shell into a helper that waits with no
  // children of its own. That copy is not a command the user started.
  const childPid = (snapshot.childrenByParent.get(terminalPid) ?? []).find(
    (pid) =>
      shellName === null ||
      commandName(pid) !== shellName ||
      (snapshot.childrenByParent.get(pid)?.length ?? 0) > 0,
  );
  if (childPid === undefined) {
    return { hasRunningSubprocess: false, childCommand: null, processIds: [] };
  }
  const processIds = new Set<number>([terminalPid]);
  const pending = [terminalPid];
  while (pending.length > 0) {
    const parentPid = pending.pop();
    if (parentPid === undefined) continue;
    for (const pid of snapshot.childrenByParent.get(parentPid) ?? []) {
      if (processIds.has(pid)) continue;
      processIds.add(pid);
      pending.push(pid);
    }
  }
  const normalized = commandName(childPid);
  return {
    hasRunningSubprocess: true,
    childCommand: normalized ? truncateTerminalWireLabel(normalized) : null,
    processIds: [...processIds],
  };
}

const POSIX_PS_ABSOLUTE_PATHS = ["/bin/ps", "/usr/bin/ps"] as const;

// Resolve `ps` to an absolute path once at startup. Spawning by bare name
// walks every PATH entry per spawn (one failed posix_spawn per directory
// until the hit), which is measurable at a 1s poll cadence on long PATHs.
const resolvePosixPsCommand = Effect.fn("terminal.resolvePosixPsCommand")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  for (const candidate of POSIX_PS_ABSOLUTE_PATHS) {
    const exists = yield* fileSystem.exists(candidate).pipe(Effect.orElseSucceed(() => false));
    if (exists) return candidate;
  }
  return "ps";
});

const posixProcessTableSnapshot = Effect.fn("terminal.posixProcessTableSnapshot")(function* (
  psCommand: string,
): Effect.fn.Return<
  TerminalProcessTableSnapshot,
  TerminalSubprocessCheckError,
  ProcessRunner.ProcessRunner
> {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const result = yield* processRunner
    .run({
      command: psCommand,
      args: ["-eo", "pid=,ppid=,comm="],
      timeout: "1 second",
      maxOutputBytes: 524_288,
      outputMode: "truncate",
      timeoutBehavior: "timedOutResult",
    })
    .pipe(
      Effect.mapError(
        (cause) =>
          new TerminalSubprocessCheckError({
            cause,
            command: "ps",
          }),
      ),
    );
  if (result.code !== 0 || result.timedOut || result.stdoutTruncated) {
    // Not authoritative: an empty or partial table would mark every terminal
    // idle and clear its registered process ids. Failing skips the tick.
    return yield* new TerminalSubprocessCheckError({
      command: "ps",
      exitCode: result.code,
      timedOut: result.timedOut,
      stdoutTruncated: result.stdoutTruncated,
    });
  }
  return parsePosixProcessTable(result.stdout);
});

const windowsProcessTableSnapshot = Effect.fn("terminal.windowsProcessTableSnapshot")(
  function* (): Effect.fn.Return<
    TerminalProcessTableSnapshot,
    TerminalSubprocessCheckError,
    ProcessRunner.ProcessRunner
  > {
    const processRunner = yield* ProcessRunner.ProcessRunner;
    const command =
      'Get-CimInstance Win32_Process -ErrorAction Stop | ForEach-Object { Write-Output "$($_.ProcessId)|$($_.ParentProcessId)|$($_.Name)" }';
    const result = yield* processRunner
      .run({
        command: "powershell.exe",
        args: ["-NoProfile", "-NonInteractive", "-Command", command],
        timeout: "1500 millis",
        maxOutputBytes: 262_144,
        outputMode: "truncate",
        timeoutBehavior: "timedOutResult",
      })
      .pipe(
        Effect.mapError(
          (cause) => new TerminalSubprocessCheckError({ cause, command: "powershell" }),
        ),
      );
    if (result.code !== 0 || result.timedOut || result.stdoutTruncated) {
      return yield* new TerminalSubprocessCheckError({
        command: "powershell",
        exitCode: result.code,
        timedOut: result.timedOut,
        stdoutTruncated: result.stdoutTruncated,
      });
    }
    const processes = result.stdout.split(/\r?\n/g).flatMap((line) => {
      const [pidRaw, ppidRaw, name = ""] = line.trim().split("|", 3);
      const pid = Number(pidRaw);
      const ppid = Number(ppidRaw);
      return Number.isInteger(pid) && pid > 0 && Number.isInteger(ppid)
        ? [{ pid, ppid, name }]
        : [];
    });
    return processTableSnapshotFromProcesses(processes);
  },
);

interface TerminalHistoryChunk {
  data: string;
  byteLength: number;
  lineBreaks: number;
}

export class BoundedTerminalHistory {
  private readonly maxLines: number;
  private readonly maxBytes: number;
  private chunks: Array<TerminalHistoryChunk | undefined> = [];
  private start = 0;
  private byteLength = 0;
  private lineBreaks = 0;
  // Reading the old string's tail on each append can force chunk concatenation.
  private lastCodeUnit: number | undefined;
  private cachedValue: string | null = "";
  /** Sets the modes the program had switched on in the text dropped from the front. */
  private droppedModes = "";
  /** Bytes in the history file, or null when only a whole write leaves it right. */
  private savedBytes: number | null = null;
  private unsaved: Array<string> = [];
  private unsavedBytes = 0;

  constructor(maxLines: number, initial: string, maxBytes = DEFAULT_HISTORY_BYTE_LIMIT) {
    this.maxLines = maxLines;
    this.maxBytes = maxBytes;
    this.append(initial);
  }

  append(text: string): void {
    if (text.length === 0) return;
    this.cachedValue = null;
    if (this.savedBytes !== null) {
      this.unsaved.push(text);
      this.unsavedBytes += Buffer.byteLength(text);
      if (this.unsavedBytes > this.maxBytes) this.saveWholeNext();
    }
    if (this.maxBytes <= 0 || this.maxLines <= 0) {
      this.clear();
      // Preserve the existing zero-line limit's trailing newline behavior.
      if (this.maxBytes > 0 && text.endsWith("\n")) this.appendChunk("\n");
      return;
    }

    let offset = 0;
    const previous = this.chunks.at(-1);
    const lastCode = this.lastCodeUnit;
    const firstCode = text.charCodeAt(0);
    if (
      previous &&
      lastCode !== undefined &&
      lastCode >= 0xd800 &&
      lastCode <= 0xdbff &&
      firstCode >= 0xdc00 &&
      firstCode <= 0xdfff
    ) {
      // Joining a split surrogate changes its UTF-8 size from 3 to 4 bytes.
      previous.data += text[0];
      previous.byteLength += 1;
      this.byteLength += 1;
      this.lastCodeUnit = firstCode;
      offset = 1;
      this.trim();
    }

    while (offset < text.length) {
      let end = Math.min(offset + MAX_HISTORY_CHUNK_LENGTH, text.length);
      const before = text.charCodeAt(end - 1);
      const after = text.charCodeAt(end);
      if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) {
        end -= 1;
      }
      const data = text.slice(offset, end);
      // Detach small chunks from large input strings so evicted prefixes can be collected.
      this.appendChunk(
        text.length > MAX_HISTORY_CHUNK_LENGTH
          ? Buffer.from(data, "utf16le").toString("utf16le")
          : data,
      );
      this.trim();
      offset = end;
    }
  }

  /** A fresh shell follows inherited output. The mark itself takes no line of scrollback. */
  startGrid(cols: number, rows: number): void {
    const mark = sizeMark(cols, rows);
    const previous = this.replay().match(sizeMarks)?.at(-1);
    if (!previous) this.droppedModes = mark + this.droppedModes;
    else if (previous !== mark) this.append(mark);
  }

  private appendChunk(data: string): void {
    const byteLength = Buffer.byteLength(data);
    let lineBreaks = 0;
    for (let index = data.indexOf("\n"); index !== -1; index = data.indexOf("\n", index + 1)) {
      lineBreaks += 1;
    }
    const previous = this.chunks.at(-1);
    if (previous && previous.data.length + data.length <= MAX_HISTORY_CHUNK_LENGTH) {
      previous.data += data;
      previous.byteLength += byteLength;
      previous.lineBreaks += lineBreaks;
    } else {
      this.chunks.push({ data, byteLength, lineBreaks });
    }
    this.byteLength += byteLength;
    this.lineBreaks += lineBreaks;
    this.lastCodeUnit = data.charCodeAt(data.length - 1);
    this.cachedValue = null;
  }

  private discardChunk(): void {
    const first = this.chunks[this.start]!;
    this.droppedModes = terminalModesAfter(first.data, this.droppedModes);
    this.byteLength -= first.byteLength;
    this.lineBreaks -= first.lineBreaks;
    this.chunks[this.start++] = undefined;
  }

  private trimChunk(offset: number, byteLength: number, lineBreaks: number): void {
    const first = this.chunks[this.start]!;
    if (offset === first.data.length) {
      this.discardChunk();
      return;
    }
    this.droppedModes = terminalModesAfter(first.data.slice(0, offset), this.droppedModes);
    first.data = first.data.slice(offset);
    first.byteLength -= byteLength;
    first.lineBreaks -= lineBreaks;
    this.byteLength -= byteLength;
    this.lineBreaks -= lineBreaks;
  }

  private trim(): void {
    const trailingNewline = this.lastCodeUnit === 10;
    let linesToDrop = this.lineBreaks + (trailingNewline ? 0 : 1) - this.maxLines;
    while (linesToDrop > 0) {
      const first = this.chunks[this.start]!;
      if (first.lineBreaks < linesToDrop) {
        linesToDrop -= first.lineBreaks;
        this.discardChunk();
        continue;
      }
      let offset = 0;
      for (let line = 0; line < linesToDrop; line += 1) {
        offset = first.data.indexOf("\n", offset) + 1;
      }
      this.trimChunk(offset, Buffer.byteLength(first.data.slice(0, offset)), linesToDrop);
      linesToDrop = 0;
    }

    while (this.byteLength > this.maxBytes) {
      const first = this.chunks[this.start]!;
      const bytesToDrop = this.byteLength - this.maxBytes;
      if (first.byteLength <= bytesToDrop) {
        this.discardChunk();
        continue;
      }
      if (first.byteLength === first.data.length && first.lineBreaks === 0) {
        // ASCII without newlines needs no scan to find the byte cutoff.
        this.trimChunk(bytesToDrop, bytesToDrop, 0);
        continue;
      }
      let offset = 0;
      let bytes = 0;
      let lineBreaks = 0;
      // Scan only the discarded prefix of one small chunk, never all history.
      while (bytes < bytesToDrop) {
        const codePoint = first.data.codePointAt(offset)!;
        bytes += codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
        offset += codePoint <= 0xffff ? 1 : 2;
        if (codePoint === 10) lineBreaks += 1;
      }
      this.trimChunk(offset, bytes, lineBreaks);
    }
    if (
      this.start === this.chunks.length ||
      (this.start > 2_048 && this.start * 2 >= this.chunks.length)
    ) {
      this.chunks = this.chunks.slice(this.start);
      this.start = 0;
      if (this.chunks.length === 0) this.lastCodeUnit = undefined;
    }
  }

  clear(): void {
    this.saveWholeNext();
    this.chunks = [];
    this.start = 0;
    this.byteLength = 0;
    this.lineBreaks = 0;
    this.lastCodeUnit = undefined;
    this.cachedValue = "";
    this.droppedModes = "";
  }

  /** Empties the history of a program that goes on, in the modes it has set. */
  clearText(): void {
    const modes = terminalModesAfter(this.value(), this.droppedModes);
    this.clear();
    this.droppedModes = modes;
  }

  /** What draws the terminal of the running program anew. */
  replay(): string {
    return this.droppedModes + this.value();
  }

  /**
   * Return the final `maxBytes` UTF-8 bytes plus the terminal modes in force before them,
   * without flattening earlier chunks into one large string.
   */
  replayTail(maxBytes: number, trailing = ""): string {
    const trailingBytes = trailing.length === 0 ? 0 : Buffer.byteLength(trailing);
    if (this.byteLength + trailingBytes <= maxBytes && this.droppedModes.length === 0) {
      return this.value() + trailing;
    }
    if (maxBytes <= 0) {
      let modes = this.droppedModes;
      for (let index = this.start; index < this.chunks.length; index += 1) {
        modes = terminalModesAfter(this.chunks[index]!.data, modes);
      }
      return terminalModesAfter(trailing, modes);
    }
    let collected = trailingBytes;
    let firstKept = this.chunks.length;
    while (firstKept > this.start && collected < maxBytes) {
      firstKept -= 1;
      collected += this.chunks[firstKept]!.byteLength;
    }
    let prefixModes = this.droppedModes;
    for (let index = this.start; index < firstKept; index += 1) {
      prefixModes = terminalModesAfter(this.chunks[index]!.data, prefixModes);
    }
    const tailText =
      this.chunks
        .slice(firstKept)
        .map((chunk) => chunk!.data)
        .join("") + trailing;
    if (firstKept === this.start && this.droppedModes.length > 0) {
      const full = this.droppedModes + tailText;
      const kept = retainedTerminalHistory(full, maxBytes);
      if (kept.length === full.length) return full;
      const dropped = full.slice(0, full.length - kept.length);
      return terminalModesAfter(dropped) + kept;
    }
    const kept = retainedTerminalHistory(tailText, maxBytes);
    const dropped = tailText.slice(0, tailText.length - kept.length);
    return terminalModesAfter(dropped, prefixModes) + kept;
  }

  value(): string {
    if (this.cachedValue !== null) return this.cachedValue;
    this.cachedValue = this.chunks
      .slice(this.start)
      .map((chunk) => chunk!.data)
      .join("");
    return this.cachedValue;
  }

  /** A saved transcript needs its original grid even after the program has ended. */
  transcript(): string {
    if (this.byteLength === 0) return "";
    const text = this.value();
    // If the byte limit fell inside a size mark, restore its missing beginning.
    const last = this.droppedModes.slice(this.droppedModes.lastIndexOf("\x1b"));
    const prefix =
      last && TERMINAL_SIZE_MARK.exec(last + text.slice(0, MAX_SIZE_MARK_LENGTH))?.index === 0
        ? last
        : (this.droppedModes.match(TERMINAL_SIZE_MARK)?.[0] ?? "");
    return prefix + text;
  }

  /** An exited shell only replays or saves until restart clears it. Keep one copy of its output. */
  finish(): void {
    if (this.chunks.length - this.start <= 1) return;
    this.chunks = [
      { data: this.value(), byteLength: this.byteLength, lineBreaks: this.lineBreaks },
    ];
    this.start = 0;
  }

  /** Makes the next save write the whole file, as after a failed one. */
  saveWholeNext(): void {
    this.savedBytes = null;
    this.unsaved = [];
    this.unsavedBytes = 0;
  }

  /**
   * What to write so the history file is up to date, counted as saved. A busy terminal saves four
   * times a second for days, so a large file only gets the new output. It is written whole again
   * once it is twice as long as the history; reading it back cuts it to the limits.
   */
  takeUnsaved(): { readonly text: string; readonly whole: boolean } {
    const lastCode = this.lastCodeUnit ?? 0;
    const whole =
      this.savedBytes === null ||
      this.byteLength <= WHOLE_HISTORY_WRITE_BYTES ||
      this.savedBytes + this.unsavedBytes > this.byteLength * 2;
    const text = whole ? this.transcript() : this.unsaved.join("");
    const savedBytes = whole
      ? this.byteLength + (text.length - this.value().length)
      : this.savedBytes! + this.unsavedBytes;
    this.saveWholeNext();
    // Half of a split character cannot be completed by adding to the file.
    if (lastCode < 0xd800 || lastCode > 0xdbff) this.savedBytes = savedBytes;
    return { text, whole };
  }
}

// Pop beyond Ghostty's eight-entry Kitty stacks on both screens before clearing
// flags. A 1049 round trip preserves the main cursor, text, and scrollback.
const INHERITED_INPUT_RESET =
  "\u001b[?1049h\u001b[<100u\u001b[=0;1u\u001b[?1049l" +
  "\u001b[?1;9;66;67;1000;1002;1003;1004;1005;1006;1015;2004;2031l" +
  "\u001b[?25;1035;1036h\u001b[<100u\u001b[=0;1u\u001b[>4m";

function neutralizeInheritedHistory(history: string, maxLines: number, maxBytes: number): string {
  // Scan exactly the cold replay window, reserving the entire longest reset so
  // neither the server nor the client can trim away the entry after we choose its exit.
  // A size alone leaves no input modes for the next process to reset.
  const hasControls = (text: string) => text.replace(sizeMarks, "").includes("\x1b");
  const resetBytes = hasControls(history)
    ? Buffer.byteLength(INHERITED_INPUT_RESET + "\u001b7\u001b[?1049l")
    : 0;
  history = new BoundedTerminalHistory(
    // The suffix occupies the empty line after a trailing newline, too.
    resetBytes > 0 && history.endsWith("\n") ? maxLines - 1 : maxLines,
    history,
    Math.max(0, maxBytes - resetBytes),
  ).transcript();
  if (!hasControls(history)) return history;
  // An unconditional 1049 reset restores a stale saved cursor on the main
  // screen. The exit must match the inherited screen's cursor-save behavior.
  let alternateScreen: number | undefined;
  // eslint-disable-next-line no-control-regex -- Match replayed alternate-screen controls.
  for (const match of history.matchAll(/\u001b(?:\[\?([0-9;]+)([hl])|(c))/gu)) {
    if (match[3]) alternateScreen = undefined;
    for (const parameter of (match[1] ?? "").split(";")) {
      const mode = Number(parameter);
      if (mode === 47 || mode === 1047 || mode === 1049) {
        alternateScreen = match[2] === "h" ? (alternateScreen ?? mode) : undefined;
      }
    }
  }
  // A client may trim away the entry, leaving us on main: save its current
  // cursor before exiting. On alternate this saves only the alternate cursor.
  const leaveAlternateScreen =
    alternateScreen === undefined ? "" : `\u001b7\u001b[?${alternateScreen}l`;
  return history + leaveAlternateScreen + INHERITED_INPUT_RESET;
}

function isCsiFinalByte(codePoint: number): boolean {
  return codePoint >= 0x40 && codePoint <= 0x7e;
}

/** Its final byte, or a cancel or the start of another control, which leave it unfinished. */
function endsCsi(codePoint: number): boolean {
  return (
    isCsiFinalByte(codePoint) ||
    codePoint === 0x18 ||
    codePoint === 0x1a ||
    codePoint === 0x1b ||
    (codePoint >= 0x80 && codePoint <= 0x9f)
  );
}

function shouldStripCsiSequence(body: string, finalByte: string): boolean {
  if (finalByte === "n") {
    return true;
  }
  if (finalByte === "R" && /^[0-9;?]*$/.test(body)) {
    return true;
  }
  if (finalByte === "c" && /^[>0-9;?]*$/.test(body)) {
    return true;
  }
  // DECRQM mode queries (…$p) and DECRPM replies (…$y): replaying a stored
  // query makes the terminal answer again, and the shell echoes the answer as
  // junk at the prompt. The `$` guard keeps setters like DECSTR (!p) and
  // DECSCL ("p) intact.
  if ((finalByte === "p" || finalByte === "y") && /^[0-9;?]*\$$/.test(body)) {
    return true;
  }
  // XTVERSION query (>q). DECSCUSR (space-intermediate q) stays.
  if (finalByte === "q" && /^>[0-9;]*$/.test(body)) {
    return true;
  }
  // Kitty keyboard protocol query/reply (?u). Restore-cursor (bare u) stays.
  if (finalByte === "u" && body.startsWith("?")) {
    return true;
  }
  return false;
}

// DECRQSS ($q) and XTGETTCAP (+q) queries plus their replies ([01]$r / [01]+r):
// pure request/response traffic with no visual value, and replaying a stored
// query triggers a fresh reply.
function shouldStripDcsSequence(content: string): boolean {
  return /^[01]?[$+][qr]/.test(content);
}

function shouldStripOscSequence(content: string): boolean {
  if (/^(10|11|12);(?:\?|rgb:)/.test(content)) return true;
  // Ghostty ignores controls and empty fields. A command with any palette setter must replay.
  if (!content.includes("?") || content.includes("\u001b")) return false;
  const [code, ...pairs] = content
    .replace(/[\0-\x1f]+/g, "")
    .split(";")
    .filter((field) => field !== "");
  return (
    code === "4" && pairs.length > 1 && pairs.every((field, at) => at % 2 === 0 || field === "?")
  );
}

function stripStringTerminator(value: string): string {
  if (value.endsWith("\u001b\\")) {
    return value.slice(0, -2);
  }
  const lastCharacter = value.at(-1);
  if (lastCharacter === "\u0007" || lastCharacter === "\u009c") {
    return value.slice(0, -1);
  }
  return value;
}

/** A longer string is no query to leave out, so one that never ends holds back only this much. */
const MAX_HELD_CONTROL_STRING = 8 * 1024;

function holdControlString(visibleText: string, held: string) {
  if (held.length <= MAX_HELD_CONTROL_STRING) return { visibleText, pendingControlSequence: held };
  const kept = held.endsWith("\u001b") ? held.length - 1 : held.length;
  return {
    visibleText: visibleText + held.slice(0, kept),
    pendingControlSequence: held.slice(kept),
  };
}

function findStringTerminatorIndex(input: string, start: number, osc: boolean): number | null {
  for (let index = start; index < input.length; index += 1) {
    const codePoint = input.charCodeAt(index);
    if (
      codePoint === 0x07 ||
      codePoint === 0x9c ||
      (osc && (codePoint === 0x18 || codePoint === 0x1a))
    ) {
      return index + 1;
    }
    if (codePoint === 0x1b) {
      if (index + 1 === input.length) return null;
      // Any other escape ends the string as well, as it does in the terminal that shows it.
      return input.charCodeAt(index + 1) === 0x5c ? index + 2 : index;
    }
  }
  return null;
}

function isEscapeIntermediateByte(codePoint: number): boolean {
  return codePoint >= 0x20 && codePoint <= 0x2f;
}

function isEscapeFinalByte(codePoint: number): boolean {
  return codePoint >= 0x30 && codePoint <= 0x7e;
}

function findEscapeSequenceEndIndex(input: string, start: number): number | null {
  let cursor = start;
  while (cursor < input.length && isEscapeIntermediateByte(input.charCodeAt(cursor))) {
    cursor += 1;
  }
  if (cursor >= input.length) {
    return null;
  }
  return isEscapeFinalByte(input.charCodeAt(cursor)) ? cursor + 1 : start + 1;
}

// eslint-disable-next-line no-control-regex -- Terminal sequence introducers must reach the parser.
const HISTORY_SEQUENCE_START = /[\u001b\u0090\u009b\u009d\u009e\u009f]/;

/** A split control is already live. Insert a resize after its final byte,
 * before any redraw in the same packet. History never answers queries. */
function terminalOutputChunk(
  pending: TerminalSessionState["pending"],
  event: Extract<PendingProcessEvent, { data: string }>,
) {
  let { data } = event;
  if (!pending.control) {
    if (event.type === "size") {
      const visibleText = pending.historyMark ? pending.historyMark + data : data;
      const fallbackData = pending.fallbackMark ? pending.fallbackMark + data : undefined;
      pending.historyMark = "";
      pending.fallbackMark = "";
      return fallbackData === undefined
        ? { data, visibleText }
        : { data, visibleText, fallbackData };
    }
    if (!HISTORY_SEQUENCE_START.test(data)) {
      if (!pending.historyMark && !pending.fallbackMark) return { data, visibleText: data };
      let visibleText = data;
      if (pending.historyMark) {
        const clean = neutralizeProgramSizeMark(pending.historyMark, data);
        visibleText = clean.out;
        pending.historyMark = clean.prefix;
      }
      let fallbackData: string | undefined;
      if (pending.fallbackMark) {
        const clean = neutralizeProgramSizeMark(pending.fallbackMark, data);
        fallbackData = clean.out;
        pending.fallbackMark = clean.prefix;
      }
      return fallbackData === undefined
        ? { data, visibleText }
        : { data, visibleText, fallbackData };
    }
  } else if (event.type === "size") {
    pending.size = data;
    return null;
  }

  const offset = pending.control.length;
  // Keep queries for the primary renderer. If a second renderer is attached,
  // it still needs every drawing command, including color setters.
  let fallback: string[] | undefined = pending.fallbackMark ? [] : undefined;
  let copied = 0;
  let sizeStart = -1;
  let sizeEnd = -1;
  const input = pending.control + data;
  pending.control = "";
  let visibleText = "";
  let rawHistory = "";
  const flushHistory = () => {
    if (!rawHistory) return;
    const clean = neutralizeProgramSizeMark(pending.historyMark, rawHistory);
    visibleText += clean.out;
    pending.historyMark = clean.prefix;
    rawHistory = "";
  };
  const pushFallback = (piece: string) => {
    const clean = neutralizeProgramSizeMark(pending.fallbackMark, piece);
    if (clean.out) fallback!.push(clean.out);
    pending.fallbackMark = clean.prefix;
  };
  const pushFallbackRange = (from: number, to: number) => {
    if (to <= from) return;
    if (sizeStart >= from && sizeStart < to) {
      pushFallback(data.slice(from, sizeStart));
      if (pending.fallbackMark) {
        fallback!.push(pending.fallbackMark);
        pending.fallbackMark = "";
      }
      fallback!.push(data.slice(sizeStart, sizeEnd));
      pushFallback(data.slice(sizeEnd, to));
      return;
    }
    pushFallback(data.slice(from, to));
  };
  let index = 0;
  while (index < input.length) {
    const code = input.charCodeAt(index);
    // C1 controls have the same meaning as ESC followed by the byte 0x40 lower.
    const esc = code === 0x1b;
    const kind = esc ? input.charCodeAt(index + 1) : code - 0x40;
    const start = index + (esc ? 2 : 1);
    let end: number | null;
    let strip = false;
    let answered = false;
    if (kind === 0x5b) {
      let cursor = start;
      while (cursor < input.length && !endsCsi(input.charCodeAt(cursor))) cursor++;
      if (cursor === input.length) end = null;
      else if (isCsiFinalByte(input.charCodeAt(cursor))) {
        end = cursor + 1;
        const final = input[cursor]!;
        strip = shouldStripCsiSequence(input.slice(start, cursor), final);
        // Status, device, mode, version and keyboard.
        answered = strip && "ncpqu".includes(final);
      } else end = cursor;
    } else if (kind === 0x5d || kind === 0x50 || kind === 0x5e || kind === 0x5f) {
      end = findStringTerminatorIndex(input, start, kind === 0x5d);
      if (end !== null) {
        const content = stripStringTerminator(input.slice(start, end));
        strip =
          (kind === 0x5d && shouldStripOscSequence(content)) ||
          (kind === 0x50 && shouldStripDcsSequence(content));
        answered = kind === 0x5d && /^1[0-2];\?$/.test(content);
      }
    } else if (esc) {
      end = findEscapeSequenceEndIndex(input, index + 1);
    } else {
      rawHistory += input[index++];
      continue;
    }

    if (end !== null && answered) {
      // The window answers these, so the phone beside it must not.
      const shift = data.length - event.data.length - offset;
      fallback ??= [];
      pushFallbackRange(copied, Math.max(0, index + shift));
      // Cancel a prefix already delivered in the previous packet.
      if (index < offset) pushFallback("\x18");
      copied = end + shift;
    }

    if (end === null) {
      const held = holdControlString(rawHistory, input.slice(index));
      pending.control = held.pendingControlSequence;
      rawHistory = held.visibleText;
      if (!pending.size || pending.control) break;
      end = input.length;
    } else if (!strip) {
      rawHistory += input.slice(index, end);
    }
    index = end;
    if (pending.size) {
      const cut = index - offset;
      sizeStart = cut;
      sizeEnd = cut + pending.size.length;
      data = data.slice(0, cut) + pending.size + data.slice(cut);
      flushHistory();
      if (pending.historyMark) {
        visibleText += pending.historyMark;
        pending.historyMark = "";
      }
      visibleText += pending.size;
      pending.size = "";
    }
  }
  flushHistory();
  if (fallback) pushFallbackRange(copied, data.length);
  return { data, visibleText, fallbackData: fallback?.join("") };
}

function legacySafeThreadId(threadId: string): string {
  return threadId.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function toSafeThreadId(threadId: string): string {
  return `terminal_${Base64Url.encode(threadId)}`;
}

function toSafeTerminalId(terminalId: string): string {
  return Base64Url.encode(terminalId);
}

function toSessionKey(threadId: string, terminalId: string): string {
  return `${threadId}\u0000${terminalId}`;
}

function shouldExcludeTerminalEnvKey(key: string): boolean {
  const normalizedKey = key.toUpperCase();
  if (normalizedKey.startsWith("T3CODE_")) {
    return true;
  }
  if (normalizedKey.startsWith("VITE_") || normalizedKey.startsWith("VSCODE_GIT_")) {
    return true;
  }
  return TERMINAL_ENV_BLOCKLIST.has(normalizedKey);
}

// Marker variables the AppImage runtime injects into the process it launches.
// They describe the AppImage itself, not the user's session, so terminals must
// not inherit them.
const APPIMAGE_RUNTIME_ENV_KEYS = ["APPIMAGE", "APPDIR", "ARGV0", "OWD"] as const;
// Colon-separated search-path variables the AppImage runtime points at its
// temporary mount (e.g. /tmp/.mount_T3-XXXX/usr/bin, the bundled glib schemas,
// and an $APPDIR/usr/share XDG data entry). Only the mount segments are
// dropped; the user's real entries are preserved. When nothing but mount
// segments remain the variable is removed entirely so consumers fall back to
// their platform default (e.g. gsettings finds the host schemas instead of
// reporting "No schemas installed"). See issues #1699 and #5059.
const APPIMAGE_PATH_LIKE_ENV_KEYS = [
  "PATH",
  "LD_LIBRARY_PATH",
  "XDG_DATA_DIRS",
  "GSETTINGS_SCHEMA_DIR",
] as const;

function isPathSegmentUnderAppDir(segment: string, appDir: string): boolean {
  return segment === appDir || segment.startsWith(`${appDir}/`);
}

// On Linux AppImage builds the runtime mounts the app under a temporary dir and
// injects APPIMAGE/APPDIR/ARGV0/OWD plus mount entries on PATH/LD_LIBRARY_PATH.
// The integrated terminal inherits the server process environment, so without
// this scrub those leak into the PTY and tools resolve against the AppImage
// mount instead of the user's real environment (e.g. `php` reporting
// PHP_BINARY as the AppImage path). See issue #1699. The scrub is gated on an
// actual AppImage launch so non-AppImage environments are left untouched.
function stripAppImageRuntimeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env.APPIMAGE === undefined && env.APPDIR === undefined) return env;

  const scrubbed: NodeJS.ProcessEnv = { ...env };
  for (const key of APPIMAGE_RUNTIME_ENV_KEYS) {
    delete scrubbed[key];
  }

  const appDir = env.APPDIR?.replace(/\/+$/, "");
  if (appDir) {
    for (const key of APPIMAGE_PATH_LIKE_ENV_KEYS) {
      const value = scrubbed[key];
      if (value === undefined) continue;
      const kept = value
        .split(":")
        .filter((segment) => segment.length > 0 && !isPathSegmentUnderAppDir(segment, appDir));
      if (kept.length > 0) {
        scrubbed[key] = kept.join(":");
      } else {
        delete scrubbed[key];
      }
    }
  }

  return scrubbed;
}

// `npx` exports the launching Node's own prefix as npm_config_prefix. In a terminal it makes nvm
// refuse to switch, or sends global installs to that Node. Any other prefix is the user's choice.
function launcherNpmPrefix(
  baseEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | undefined {
  if (platform === "win32") return undefined;
  const execPath = baseEnv.npm_node_execpath;
  if (!execPath) return undefined;
  // Homebrew's Node runs from <prefix>/Cellar/<formula>/<version>/bin/node.
  return execPath.replace(/(?:\/Cellar\/[^/]+\/[^/]+)?\/bin\/node$/u, "");
}

function createTerminalSpawnEnv(
  baseEnv: NodeJS.ProcessEnv,
  runtimeEnv: Record<string, string> | null | undefined,
  platform: NodeJS.Platform,
  home: string,
): NodeJS.ProcessEnv {
  const npmPrefix = launcherNpmPrefix(baseEnv, platform);
  const spawnEnv: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (shouldExcludeTerminalEnvKey(key)) continue;
    if (key === "npm_config_prefix" && value === npmPrefix) continue;
    // VS Code's own helper asks its window for the password, and fails once that is closed.
    if (key === "GIT_ASKPASS" && baseEnv.VSCODE_GIT_ASKPASS_MAIN) continue;
    spawnEnv[key] = value;
  }
  if (runtimeEnv) {
    for (const [key, value] of Object.entries(runtimeEnv)) {
      const existingKey =
        platform === "win32"
          ? Object.keys(spawnEnv).find((candidate) => candidate.toLowerCase() === key.toLowerCase())
          : undefined;
      spawnEnv[existingKey ?? key] = expandHomeVariable(
        platform === "win32" ? key.toUpperCase() : key,
        value,
        home,
      );
    }
  }
  // An explicit empty override opts out for terminals started without a client.
  // Otherwise both PTY backends feed truecolor-capable terminal clients.
  if (!spawnEnv.COLORTERM && runtimeEnv?.COLORTERM === undefined) {
    spawnEnv.COLORTERM = "truecolor";
  }
  // fish 4.1+ can wait 10s at startup for a DA1 reply before a renderer can answer.
  // Skip the query unless the user or provider already chose `query-term` or `no-query-term`.
  const fishFeaturesKey =
    platform === "win32"
      ? (Object.keys(spawnEnv).find((candidate) => candidate.toLowerCase() === "fish_features") ??
        "fish_features")
      : "fish_features";
  const fishFeatures = spawnEnv[fishFeaturesKey];
  if (!fishFeatures?.includes("query-term")) {
    spawnEnv[fishFeaturesKey] = fishFeatures ? `${fishFeatures},no-query-term` : "no-query-term";
  }
  return stripAppImageRuntimeEnv(spawnEnv);
}

function normalizedRuntimeEnv(env: NodeJS.ProcessEnv | undefined): Record<string, string> | null {
  if (!env) return null;
  const entries = Object.entries(env).filter(
    (entry): entry is [string, string] => entry[1] !== undefined,
  );
  if (entries.length === 0) return null;
  return Object.fromEntries(entries.toSorted(([left], [right]) => left.localeCompare(right)));
}

interface TerminalManagerOptions {
  logsDir: string;
  historyLineLimit?: number;
  historyByteLimit?: number;
  ptyAdapter: PtyAdapter.PtyAdapter["Service"];
  shellResolver?: () => string;
  env?: NodeJS.ProcessEnv;
  /**
   * Catalog cache and tool directories for managed ACP Registry installs. Their
   * install directories are appended to the terminal PATH so users can run
   * managed agents by name (e.g. `kimi login`).
   */
  managedBinaryCacheDir?: string;
  managedBinaryToolsDir?: string;
  subprocessInspector?: TerminalSubprocessInspector;
  processTable?: Effect.Effect<
    ReadonlyArray<ResourceMonitorProcessTableEntry>,
    TerminalSubprocessCheckError
  >;
  subprocessPollIntervalMs?: number;
  processKillGraceMs?: number;
  maxRetainedInactiveSessions?: number;
  registerTerminalProcesses?: (input: {
    readonly threadId: string;
    readonly terminalId: string;
    readonly processIds: ReadonlyArray<number>;
  }) => Effect.Effect<void>;
  unregisterTerminal?: (input: {
    readonly threadId: string;
    readonly terminalId: string;
  }) => Effect.Effect<void>;
  resolveProviderInstanceEnvironment?: (
    providerInstanceId: string,
    env: Record<string, string> | undefined,
    inheritedEnvironment: NodeJS.ProcessEnv,
    cwd: string,
  ) => Effect.Effect<
    Record<string, string>,
    TerminalProviderInstanceNotFoundError | TerminalProviderEnvironmentError
  >;
}

export const resolveProviderInstanceTerminalEnvironment = Effect.fn(
  "terminal.resolveProviderInstanceTerminalEnvironment",
)(function* (input: {
  readonly serverSettings: ServerSettings.ServerSettingsService["Service"];
  readonly path: Path.Path;
  readonly rawProviderInstanceId: string;
  readonly stateDir?: string;
  readonly cwd?: string;
  readonly inheritedEnvironment?: NodeJS.ProcessEnv;
  readonly env: Record<string, string> | undefined;
}) {
  const providerInstanceId = ProviderInstanceId.make(input.rawProviderInstanceId);
  const settings = yield* input.serverSettings.getSettings.pipe(
    Effect.mapError((cause) => new TerminalProviderEnvironmentError({ providerInstanceId, cause })),
  );
  const instance = deriveProviderInstanceConfigMap(settings)[providerInstanceId];
  if (instance === undefined) {
    return yield* new TerminalProviderInstanceNotFoundError({ providerInstanceId });
  }

  const platform = yield* HostProcess.Platform;
  const inherited = input.inheritedEnvironment ?? {};
  const inheritedSqlite = Object.fromEntries(
    Object.entries(inherited).filter(
      ([key]) => (platform === "win32" ? key.toUpperCase() : key) === "CODEX_SQLITE_HOME",
    ),
  );
  let resolved = yield* instance.driver === "codex"
    ? mergeCodexEnvironment(instance.environment, inheritedSqlite, input.env ?? {})
    : mergeProviderInstanceEnvironment(instance.environment, input.env ?? {});
  if (instance.driver === "codex") {
    const config = decodeCodexSettings(instance.config ?? {});
    if (Option.isSome(config)) {
      const layout = yield* resolveCodexHomeLayout(config.value).pipe(
        Effect.provideService(Path.Path, input.path),
      );
      const recoveryLayout =
        config.value.setupMode === "managed" && input.stateDir
          ? yield* resolveManagedCodexHomeLayout(
              input.stateDir,
              providerInstanceId,
              config.value,
            ).pipe(Effect.provideService(Path.Path, input.path))
          : layout;
      resolved = withCodexSqliteHome(layout, resolved);
      if (layout.effectiveHomePath)
        resolved = { ...resolved, CODEX_HOME: layout.effectiveHomePath };
      yield* Effect.gen(function* () {
        yield* inspectCodexShadowSqlite(recoveryLayout);
        if (input.inheritedEnvironment === undefined) return;
        const projected = createTerminalSpawnEnv(
          inherited,
          normalizedRuntimeEnv(resolved),
          platform,
          yield* HostProcess.HomeDirectory,
        );
        const selected = Object.entries(projected).find(
          ([key]) => (platform === "win32" ? key.toUpperCase() : key) === "CODEX_HOME",
        )?.[1];
        if (!selected && platform === "win32") return;
        const home =
          selected ||
          input.path.join(projected.HOME || (yield* HostProcess.HomeDirectory), ".codex");
        const selectedPath = input.path.isAbsolute(home)
          ? home
          : (input.cwd ?? ".") + input.path.sep + home;
        const sameDirectory = (left: string, right: string) =>
          Effect.gen(function* () {
            if (left === right) return true;
            const fs = yield* FileSystem.FileSystem;
            const [a, b] = yield* Effect.all([
              fs.stat(left).pipe(Effect.option),
              fs.stat(right).pipe(Effect.option),
            ]);
            return (
              Option.isSome(a) &&
              Option.isSome(b) &&
              a.value.type === "Directory" &&
              b.value.type === "Directory" &&
              Option.isSome(a.value.ino) &&
              Option.isSome(b.value.ino) &&
              a.value.ino.value > 0 &&
              a.value.ino.value === b.value.ino.value &&
              a.value.dev === b.value.dev
            );
          });
        if (
          recoveryLayout.mode === "authOverlay" &&
          recoveryLayout.effectiveHomePath &&
          (yield* sameDirectory(selectedPath, recoveryLayout.effectiveHomePath))
        ) {
          resolved = withCodexSqliteHome(recoveryLayout, resolved);
          return;
        }
        if (yield* sameDirectory(selectedPath, layout.sharedHomePath)) return;
        yield* inspectCodexShadowSqlite({
          ...layout,
          mode: "authOverlay",
          effectiveHomePath: selectedPath,
        });
      }).pipe(
        Effect.provideService(Path.Path, input.path),
        Effect.mapError(
          (cause) =>
            new TerminalProviderEnvironmentError({
              providerInstanceId,
              cause,
              ...(cause._tag === "CodexShadowHomeSqliteRecoveryRequiredError"
                ? { detail: CODEX_SQLITE_RECOVERY_GUIDANCE }
                : {}),
            }),
        ),
      );
    }
  } else if (instance.driver === "claudeAgent") {
    const config = decodeClaudeSettings(instance.config ?? {});
    if (Option.isSome(config)) {
      resolved = yield* makeClaudeEnvironment(config.value, resolved).pipe(
        Effect.provideService(Path.Path, input.path),
      );
    }
  }

  return Object.fromEntries(
    Object.entries(resolved).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
});

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.fn("TerminalManager.make")(function* () {
  const { terminalLogsDir, providerStatusCacheDir, baseDir, stateDir } =
    yield* ServerConfig.ServerConfig;
  const ptyAdapter = yield* PtyAdapter.PtyAdapter;
  const portDiscovery = yield* PortScanner.PortDiscovery;
  const nativeTelemetry = yield* NativeTelemetryClient.NativeTelemetryClient;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const resolveProviderInstanceEnvironment = Effect.fn(
    "terminal.resolveProviderInstanceEnvironment",
  )(
    (
      rawProviderInstanceId: string,
      env: Record<string, string> | undefined,
      inheritedEnvironment: NodeJS.ProcessEnv,
      cwd: string,
    ) =>
      resolveProviderInstanceTerminalEnvironment({
        serverSettings,
        path,
        rawProviderInstanceId,
        stateDir,
        inheritedEnvironment,
        cwd,
        env,
      }).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem)),
  );
  return yield* makeWithOptions({
    logsDir: terminalLogsDir,
    ptyAdapter,
    processTable: nativeTelemetry.processTable.pipe(
      Effect.mapError(
        (cause) => new TerminalSubprocessCheckError({ cause, command: "resource-monitor" }),
      ),
    ),
    managedBinaryCacheDir: providerStatusCacheDir,
    managedBinaryToolsDir: path.join(baseDir, "tools"),
    registerTerminalProcesses: portDiscovery.registerTerminalProcesses,
    unregisterTerminal: portDiscovery.unregisterTerminal,
    resolveProviderInstanceEnvironment,
  });
});

export const makeWithOptions = Effect.fn("TerminalManager.makeWithOptions")(function* (
  options: TerminalManagerOptions,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const context = yield* Effect.context<never>();
  const runFork = Effect.runForkWith(context);

  const logsDir = options.logsDir;
  const historyLineLimit = options.historyLineLimit ?? DEFAULT_HISTORY_LINE_LIMIT;
  const historyByteLimit = options.historyByteLimit ?? DEFAULT_HISTORY_BYTE_LIMIT;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const agentScope = yield* AgentScope;
  // Terminals must inherit the user's full environment (minus the blocklist
  // applied in createTerminalSpawnEnv) — an allowlist here silently strips
  // things like PSModulePath, DISPLAY, proxies, and toolchain variables.
  // `options.env` is the test seam.
  const baseEnv = options.env ?? process.env;
  const shellResolver = options.shellResolver ?? (() => defaultShellResolver(platform, baseEnv));
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const resolveLaunchInputEnvironment = Effect.fn("terminal.resolveLaunchInputEnvironment")(
    function* <Input extends TerminalOpenInput | TerminalAttachInput | TerminalRestartInput>(
      input: Input,
    ): Effect.fn.Return<
      Input,
      TerminalProviderInstanceNotFoundError | TerminalProviderEnvironmentError
    > {
      if (input.providerInstanceId === undefined) return input;
      const resolver = options.resolveProviderInstanceEnvironment;
      if (resolver === undefined) {
        return yield* new TerminalProviderInstanceNotFoundError({
          providerInstanceId: ProviderInstanceId.make(input.providerInstanceId),
        });
      }
      const env = yield* resolver(input.providerInstanceId, input.env, baseEnv, input.cwd ?? ".");
      return { ...input, env };
    },
  );
  // One process-table snapshot per poll tick, shared across every terminal.
  // Per-terminal `pgrep`/`ps` calls multiply spawn load by terminal count and
  // can exhaust the PID space on hosts with many sessions (#6332).
  const fallbackProcessTableSnapshot = (
    platform === "win32"
      ? windowsProcessTableSnapshot()
      : posixProcessTableSnapshot(yield* resolvePosixPsCommand())
  ).pipe(Effect.provideService(ProcessRunner.ProcessRunner, processRunner));
  const fetchProcessTableSnapshot: Effect.Effect<
    {
      readonly snapshot: TerminalProcessTableSnapshot;
      /**
       * False when the sidecar snapshot failed and this table came from the
       * spawned fallback. The data is still applied, but the tick counts as
       * a failure so polling backs off instead of hot-looping the fallback.
       */
      readonly snapshotSucceeded: boolean;
    },
    TerminalSubprocessCheckError
  > = options.processTable
    ? options.processTable.pipe(
        Effect.map((entries) => ({
          snapshot: processTableSnapshotFromProcesses(entries),
          snapshotSucceeded: true,
        })),
        Effect.catch(() =>
          fallbackProcessTableSnapshot.pipe(
            Effect.map((snapshot) => ({ snapshot, snapshotSucceeded: false })),
          ),
        ),
      )
    : fallbackProcessTableSnapshot.pipe(
        Effect.map((snapshot) => ({ snapshot, snapshotSucceeded: true })),
      );
  const customSubprocessInspector = options.subprocessInspector;
  const acquireSubprocessInspector: Effect.Effect<
    {
      readonly inspector: TerminalSubprocessInspector;
      readonly snapshotSucceeded: boolean;
    },
    TerminalSubprocessCheckError
  > =
    customSubprocessInspector !== undefined
      ? Effect.succeed({ inspector: customSubprocessInspector, snapshotSucceeded: true })
      : Effect.map(
          fetchProcessTableSnapshot,
          ({
            snapshot,
            snapshotSucceeded,
          }): {
            readonly inspector: TerminalSubprocessInspector;
            readonly snapshotSucceeded: boolean;
          } => ({
            inspector: (terminalPid) =>
              Effect.succeed(deriveSubprocessInspectResult(snapshot, terminalPid, platform)),
            snapshotSucceeded,
          }),
        );
  const subprocessPollIntervalMs =
    options.subprocessPollIntervalMs ?? DEFAULT_SUBPROCESS_POLL_INTERVAL_MS;
  const processKillGraceMs = options.processKillGraceMs ?? DEFAULT_PROCESS_KILL_GRACE_MS;
  const maxRetainedInactiveSessions =
    options.maxRetainedInactiveSessions ?? DEFAULT_MAX_RETAINED_INACTIVE_SESSIONS;
  const registerTerminalProcesses = options.registerTerminalProcesses ?? (() => Effect.void);
  const unregisterTerminal = options.unregisterTerminal ?? (() => Effect.void);

  yield* fileSystem.makeDirectory(logsDir, { recursive: true }).pipe(Effect.orDie);

  const managerStateRef = yield* SynchronizedRef.make<TerminalManagerState>({
    sessions: new Map(),
    killFibers: new Map(),
  });
  const serverStart = yield* nowIso;
  let shellCount = 0;
  const threadLocks = yield* KeyedLock.make<string>();
  const terminalEventListeners = new Set<(event: TerminalEvent) => Effect.Effect<void>>();
  type Viewer = "primary" | "fallback" | "observer";
  type SessionListener = {
    viewer: Viewer;
    send: (event: TerminalEvent) => Effect.Effect<void>;
  };
  const sessionEventListeners = new Map<string, Set<SessionListener>>();
  const commandEndListeners = new Set<(cwd: string) => Effect.Effect<void>>();
  const sessionStarted = yield* Latch.make();
  /**
   * New terminals count their events on from here. If they began at zero, a viewer that joins meanwhile
   * could not tell the end of the closed one from theirs.
   */
  let lastClosedSequence = 0;
  const workerScope = yield* Scope.make("sequential");
  yield* Effect.addFinalizer(() => Scope.close(workerScope, Exit.void));

  const publishEvent = (event: TerminalEvent, fallbackData?: string) =>
    Effect.gen(function* () {
      const scopedListeners = sessionEventListeners.get(
        toSessionKey(event.threadId, event.terminalId),
      );
      if (scopedListeners !== undefined) {
        // One viewer answers a program's question: the window opened last, else the phone.
        const viewers = [...scopedListeners];
        const answers =
          fallbackData === undefined
            ? undefined
            : (viewers.findLast(({ viewer }) => viewer === "primary") ??
              viewers.findLast(({ viewer }) => viewer === "fallback"));
        for (const listener of viewers) {
          const next =
            fallbackData === undefined ||
            event.type !== "output" ||
            listener === answers ||
            listener.viewer === "observer"
              ? event
              : { ...event, data: fallbackData };
          if (next.type === "output" && !next.data) continue;
          yield* listener.send(next).pipe(Effect.ignoreCause({ log: true }));
        }
      }
      for (const listener of terminalEventListeners) {
        yield* listener(event).pipe(Effect.ignoreCause({ log: true }));
      }
    });

  /** Also for a shell that ends: a command typed just before it is over, too. */
  const tellCommandEnd = (session: TerminalSessionState) =>
    Effect.suspend(() => {
      if (session.enteredCommand === null) return Effect.void;
      session.enteredCommand = null;
      const { cwd } = session;
      return Effect.forEach(commandEndListeners, (listener) => listener(cwd), {
        discard: true,
      }).pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(workerScope), Effect.asVoid);
    });

  const historyPath = (threadId: string, terminalId: string) => {
    const threadPart = toSafeThreadId(threadId);
    if (terminalId === DEFAULT_TERMINAL_ID) {
      return path.join(logsDir, `${threadPart}.log`);
    }
    return path.join(logsDir, `${threadPart}_${toSafeTerminalId(terminalId)}.log`);
  };

  const legacyHistoryPath = (threadId: string) =>
    path.join(logsDir, `${legacySafeThreadId(threadId)}.log`);

  const readManagerState = SynchronizedRef.get(managerStateRef);

  const cleanInactiveHistories = Effect.gen(function* () {
    if (Option.isSome(yield* fileSystem.readLink(logsDir).pipe(Effect.option))) return;
    const root = yield* fileSystem.realPath(logsDir);
    const rootInfo = yield* fileSystem.stat(root);
    // Do not follow a replaced history root or a history file symlink.
    const cutoff = (yield* Clock.currentTimeMillis) - INACTIVE_HISTORY_RETENTION_MS;
    const protectedHistory = (name: string) =>
      readManagerState.pipe(
        Effect.map((state) =>
          [...state.sessions.values()].some(
            (session) =>
              path.basename(historyPath(session.threadId, session.terminalId)) === name ||
              path.basename(legacyHistoryPath(session.threadId)) === name,
          ),
        ),
      );
    // The server starts only once this is done, so the many files that stay cost one look each.
    const expired = yield* Effect.filter(
      yield* fileSystem.readDirectory(root),
      (name) =>
        name.endsWith(".log")
          ? fileSystem.stat(path.join(root, name)).pipe(
              Effect.map(({ mtime }) => Option.exists(mtime, (at) => at.getTime() < cutoff)),
              Effect.orElseSucceed(() => false),
            )
          : Effect.succeed(false),
      { concurrency: 16 },
    );
    for (const name of expired) {
      if (yield* protectedHistory(name)) continue;
      const target = path.join(root, name);
      yield* Effect.gen(function* () {
        if ((yield* fileSystem.realPath(target)) !== target) return;
        const previous = yield* fileSystem.stat(target);
        const modified = Option.getOrNull(previous.mtime);
        if (previous.type !== "File" || modified === null || modified.getTime() >= cutoff) return;
        const currentRoot = yield* fileSystem.stat(logsDir);
        const current = yield* fileSystem.stat(target);
        if (
          currentRoot.dev !== rootInfo.dev ||
          !Equal.equals(currentRoot.ino, rootInfo.ino) ||
          current.dev !== previous.dev ||
          !Equal.equals(current.ino, previous.ino) ||
          !Equal.equals(current.mtime, previous.mtime) ||
          (yield* fileSystem.realPath(logsDir)) !== root ||
          (yield* fileSystem.realPath(target)) !== target ||
          (yield* protectedHistory(name))
        )
          return;
        yield* fileSystem.remove(target);
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not expire inactive terminal history", { cause }),
        ),
      );
    }
  }).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Could not inspect inactive terminal histories", { cause }),
    ),
  );
  yield* cleanInactiveHistories;
  yield* Effect.sleep("24 hours").pipe(
    Effect.andThen(cleanInactiveHistories),
    Effect.forever,
    Effect.forkIn(workerScope),
  );

  const modifyManagerState = <A>(
    f: (state: TerminalManagerState) => readonly [A, TerminalManagerState],
  ) => SynchronizedRef.modify(managerStateRef, f);

  const withThreadLock = <A, E, R>(
    threadId: string,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> => threadLocks.withLock(threadId, effect);

  const clearKillFiber = Effect.fn("terminal.clearKillFiber")(function* (
    process: PtyAdapter.PtyProcess | null,
  ) {
    if (!process) return;
    const fiber: Option.Option<Fiber.Fiber<void, never>> = yield* modifyManagerState<
      Option.Option<Fiber.Fiber<void, never>>
    >((state) => {
      const existing: Option.Option<Fiber.Fiber<void, never>> = Option.fromNullishOr(
        state.killFibers.get(process),
      );
      if (Option.isNone(existing)) {
        return [Option.none<Fiber.Fiber<void, never>>(), state] as const;
      }
      const killFibers = new Map(state.killFibers);
      killFibers.delete(process);
      return [existing, { ...state, killFibers }] as const;
    });
    if (Option.isSome(fiber)) {
      yield* Fiber.interrupt(fiber.value).pipe(Effect.ignore);
    }
  });

  const registerKillFiber = Effect.fn("terminal.registerKillFiber")(function* (
    process: PtyAdapter.PtyProcess,
    fiber: Fiber.Fiber<void, never>,
  ) {
    yield* modifyManagerState((state) => {
      const killFibers = new Map(state.killFibers);
      killFibers.set(process, fiber);
      return [undefined, { ...state, killFibers }] as const;
    });
  });

  const runKillEscalation = Effect.fn("terminal.runKillEscalation")(function* (
    process: PtyAdapter.PtyProcess,
    threadId: string,
    terminalId: string,
  ) {
    // What closing a terminal window sends. An interactive shell ignores SIGTERM and passes only
    // SIGHUP on to its background jobs, which would otherwise outlive their terminal.
    const terminated = yield* Effect.try({
      try: () => process.kill("SIGHUP"),
      catch: (cause) =>
        new TerminalProcessSignalError({
          cause,
          signal: "SIGHUP",
          terminalPid: process.pid,
        }),
    }).pipe(
      Effect.as(true),
      Effect.catch((error) =>
        Effect.logWarning("failed to kill terminal process", {
          threadId,
          terminalId,
          signal: "SIGHUP",
          cause: error,
        }).pipe(Effect.as(false)),
      ),
    );
    if (!terminated) {
      return;
    }

    yield* Effect.sleep(processKillGraceMs);

    yield* Effect.try({
      try: () => process.kill("SIGKILL"),
      catch: (cause) =>
        new TerminalProcessSignalError({
          cause,
          signal: "SIGKILL",
          terminalPid: process.pid,
        }),
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("failed to force-kill terminal process", {
          threadId,
          terminalId,
          signal: "SIGKILL",
          cause: error,
        }),
      ),
    );
  });

  const startKillEscalation = Effect.fn("terminal.startKillEscalation")(function* (
    process: PtyAdapter.PtyProcess,
    threadId: string,
    terminalId: string,
  ) {
    const fiber = yield* runKillEscalation(process, threadId, terminalId).pipe(
      Effect.ensuring(
        modifyManagerState((state) => {
          if (!state.killFibers.has(process)) {
            return [undefined, state] as const;
          }
          const killFibers = new Map(state.killFibers);
          killFibers.delete(process);
          return [undefined, { ...state, killFibers }] as const;
        }),
      ),
      Effect.forkIn(workerScope),
    );

    yield* registerKillFiber(process, fiber);
  });

  // Keep the last good transcript until the replacement has been written in full.
  // Clearing can truncate in place even on a disk with no room for a temporary file.
  const replaceHistory = (filePath: string, contents: string) =>
    contents.length === 0
      ? fileSystem.writeFileString(filePath, contents)
      : writeFileStringAtomically({ filePath, contents }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        );

  /** Released when somebody waits for a save: the ones that wait for more output go on at once. */
  const saveNow = Latch.makeUnsafe();
  const persistWorker = yield* makeKeyedCoalescingWorker<
    string,
    PersistHistoryRequest,
    never,
    never
  >({
    // Each save waits a moment for more output, so in one line behind the others a terminal
    // waited a quarter of a second for every one that prints before it was closed.
    concurrency: MAX_CONCURRENT_HISTORY_SAVES,
    merge: (current, next) => ({
      history: next.history,
      immediate: current.immediate || next.immediate,
    }),
    process: Effect.fn("terminal.persistHistoryWorker")(function* (sessionKey, request) {
      if (!request.immediate) {
        yield* Effect.raceFirst(Effect.sleep(DEFAULT_PERSIST_DEBOUNCE_MS), saveNow.await);
      }

      const [threadId, terminalId] = sessionKey.split("\u0000");
      if (!threadId || !terminalId) {
        return;
      }

      if (request.immediate) request.history.saveWholeNext();
      const { text, whole } = request.history.takeUnsaved();
      const filePath = historyPath(threadId, terminalId);
      yield* (
        whole
          ? replaceHistory(filePath, text)
          : fileSystem.writeFileString(filePath, text, { flag: "a" })
      ).pipe(
        Effect.catch((error) => {
          request.history.saveWholeNext();
          return Effect.logWarning("failed to persist terminal history", {
            threadId,
            terminalId,
            error,
          });
        }),
      );
    }),
  }).pipe(Effect.provideService(Scope.Scope, workerScope));

  // Finish even the saves of shells already evicted from memory. Keep the latch open
  // for queued batches and drain before the worker fibers stop, in the same sequential scope.
  yield* Scope.addFinalizer(workerScope, saveNow.open.pipe(Effect.andThen(persistWorker.drain)));

  const queuePersist = Effect.fn("terminal.queuePersist")(function* (
    threadId: string,
    terminalId: string,
    history: BoundedTerminalHistory,
  ) {
    yield* persistWorker.enqueue(toSessionKey(threadId, terminalId), {
      history,
      immediate: false,
    });
  });

  const flushPersist = Effect.fn("terminal.flushPersist")(function* (
    threadId: string,
    terminalId: string,
  ) {
    yield* saveNow.release;
    yield* persistWorker.drainKey(toSessionKey(threadId, terminalId));
  });

  const persistHistory = Effect.fn("terminal.persistHistory")(function* (
    threadId: string,
    terminalId: string,
    history: BoundedTerminalHistory,
  ) {
    yield* persistWorker.enqueue(toSessionKey(threadId, terminalId), {
      history,
      immediate: true,
    });
    yield* flushPersist(threadId, terminalId);
  });

  const readHistoryTail = Effect.fn("terminal.readHistoryTail")(function* (filePath: string) {
    const file = yield* fileSystem.open(filePath, { flag: "r" });
    const info = yield* file.stat;
    const limit = BigInt(historyByteLimit);
    // An incrementally saved file can hold two windows. Its first window
    // may contain the only size for the second. Keep legacy reads bounded.
    const maxSaved = 2n * limit + BigInt(MAX_SIZE_MARK_LENGTH);
    const offset = info.size > maxSaved ? info.size - limit : 0n;
    yield* file.seek(offset, "start");
    const bytes = new Uint8Array(Number(info.size - offset));
    let length = 0;
    while (length < bytes.length) {
      const read = Number(yield* file.read(bytes.subarray(length)));
      if (read === 0) break;
      length += read;
    }
    let start = 0;
    if (offset > 0n) {
      // A tail read can start inside a UTF-8 code point. Skip its remaining bytes.
      while (start < length && ((bytes[start] ?? 0) & 0xc0) === 0x80) start += 1;
    }
    return {
      history: new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes.subarray(start, length)),
      truncated: offset > 0n,
    };
  });

  const readHistory = Effect.fn("terminal.readHistory")(function* (
    threadId: string,
    terminalId: string,
  ) {
    const nextPath = historyPath(threadId, terminalId);
    if (
      yield* fileSystem
        .exists(nextPath)
        .pipe(
          Effect.mapError(
            (cause) => new TerminalHistoryError({ operation: "read", threadId, terminalId, cause }),
          ),
        )
    ) {
      const { history: raw, truncated } = yield* readHistoryTail(nextPath).pipe(
        Effect.scoped,
        Effect.mapError(
          (cause) => new TerminalHistoryError({ operation: "read", threadId, terminalId, cause }),
        ),
      );
      const history = new BoundedTerminalHistory(historyLineLimit, raw, historyByteLimit);
      const capped = history.transcript();
      if (truncated || capped !== raw) {
        // A full disk must not keep the terminal from opening; the next save tries again.
        yield* replaceHistory(nextPath, capped).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("failed to shorten terminal history", {
              threadId,
              terminalId,
              cause,
            }),
          ),
        );
      }
      return history;
    }

    if (terminalId !== DEFAULT_TERMINAL_ID) {
      return new BoundedTerminalHistory(historyLineLimit, "", historyByteLimit);
    }

    const legacyPath = legacyHistoryPath(threadId);
    if (
      !(yield* fileSystem
        .exists(legacyPath)
        .pipe(
          Effect.mapError(
            (cause) =>
              new TerminalHistoryError({ operation: "migrate", threadId, terminalId, cause }),
          ),
        ))
    ) {
      return new BoundedTerminalHistory(historyLineLimit, "", historyByteLimit);
    }

    const { history: raw } = yield* readHistoryTail(legacyPath).pipe(
      Effect.scoped,
      Effect.mapError(
        (cause) => new TerminalHistoryError({ operation: "migrate", threadId, terminalId, cause }),
      ),
    );
    const history = new BoundedTerminalHistory(historyLineLimit, raw, historyByteLimit);
    const capped = history.transcript();
    yield* replaceHistory(nextPath, capped).pipe(
      Effect.mapError(
        (cause) => new TerminalHistoryError({ operation: "migrate", threadId, terminalId, cause }),
      ),
    );
    yield* fileSystem.remove(legacyPath, { force: true }).pipe(
      Effect.catch((cleanupError) =>
        Effect.logWarning("failed to remove legacy terminal history", {
          threadId,
          error: cleanupError,
        }),
      ),
    );
    return history;
  });

  const deleteHistory = Effect.fn("terminal.deleteHistory")(function* (
    threadId: string,
    terminalId: string,
  ) {
    yield* fileSystem.remove(historyPath(threadId, terminalId), { force: true }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("failed to delete terminal history", {
          threadId,
          terminalId,
          error,
        }),
      ),
    );
    if (terminalId === DEFAULT_TERMINAL_ID) {
      yield* fileSystem.remove(legacyHistoryPath(threadId), { force: true }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("failed to delete terminal history", {
            threadId,
            terminalId,
            error,
          }),
        ),
      );
    }
  });

  const deleteAllHistoryForThread = Effect.fn("terminal.deleteAllHistoryForThread")(function* (
    threadId: string,
  ) {
    const threadPrefix = `${toSafeThreadId(threadId)}_`;
    const entries = yield* fileSystem
      .readDirectory(logsDir, { recursive: false })
      .pipe(Effect.orElseSucceed(() => [] as Array<string>));
    yield* Effect.forEach(
      entries.filter(
        (name) =>
          name === `${toSafeThreadId(threadId)}.log` ||
          name === `${legacySafeThreadId(threadId)}.log` ||
          name.startsWith(threadPrefix),
      ),
      (name) =>
        fileSystem.remove(path.join(logsDir, name), { force: true }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("failed to delete terminal histories for thread", {
              threadId,
              error,
            }),
          ),
        ),
      { discard: true },
    );
  });

  const assertValidCwd = Effect.fn("terminal.assertValidCwd")(function* (cwd: string) {
    const stat = fileSystem.stat(cwd).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          cause.reason._tag === "NotFound"
            ? new TerminalCwdNotFoundError({ cwd })
            : new TerminalCwdStatError({ cwd, cause }),
      }),
    );
    const stats = yield* stat.pipe(
      Effect.catchTags({
        TerminalCwdNotFoundError: (error) =>
          Effect.flatMap(TerminalCwdRecovery, (recover) =>
            recover(error).pipe(Effect.andThen(stat)),
          ),
      }),
    );
    if (stats.type !== "Directory") {
      return yield* new TerminalCwdNotDirectoryError({ cwd });
    }
  });

  const getSession = Effect.fn("terminal.getSession")(function* (
    threadId: string,
    terminalId: string,
  ): Effect.fn.Return<Option.Option<TerminalSessionState>> {
    return yield* Effect.map(readManagerState, (state) =>
      Option.fromNullishOr(state.sessions.get(toSessionKey(threadId, terminalId))),
    );
  });

  const requireSession = Effect.fn("terminal.requireSession")(function* (
    threadId: string,
    terminalId: string,
  ): Effect.fn.Return<TerminalSessionState, TerminalSessionLookupError> {
    return yield* Effect.flatMap(getSession(threadId, terminalId), (session) =>
      Effect.fromOption(session, () => new TerminalSessionLookupError({ threadId, terminalId })),
    );
  });

  const sessionsForThread = Effect.fn("terminal.sessionsForThread")(function* (threadId: string) {
    return yield* readManagerState.pipe(
      Effect.map((state) =>
        [...state.sessions.values()].filter((session) => session.threadId === threadId),
      ),
    );
  });

  const evictInactiveSessionsIfNeeded = Effect.fn("terminal.evictInactiveSessionsIfNeeded")(
    function* () {
      yield* modifyManagerState((state) => {
        const inactiveSessions = [...state.sessions.values()].filter(
          (session) => session.status === "exited" || session.status === "error",
        );
        if (inactiveSessions.length <= maxRetainedInactiveSessions) {
          return [undefined, state] as const;
        }

        inactiveSessions.sort(
          (left, right) =>
            left.updatedAt.localeCompare(right.updatedAt) ||
            left.threadId.localeCompare(right.threadId) ||
            left.terminalId.localeCompare(right.terminalId),
        );

        const sessions = new Map(state.sessions);

        const toEvict = inactiveSessions.length - maxRetainedInactiveSessions;
        for (const session of inactiveSessions.slice(0, toEvict)) {
          const key = toSessionKey(session.threadId, session.terminalId);
          sessions.delete(key);
        }

        return [undefined, { ...state, sessions }] as const;
      });
    },
  );

  const drainProcessEvents = Effect.fn("terminal.drainProcessEvents")(function* (
    session: TerminalSessionState,
    expectedProcess: PtyAdapter.PtyProcess,
  ) {
    while (true) {
      const action: DrainProcessEventAction = yield* Effect.sync(() => {
        // A restart replaces the queue while a listener may still be handling old output.
        // Only the process that owns the current queue can consume or clear it.
        if (session.process !== expectedProcess || session.status !== "running") {
          return { type: "idle" } as const;
        }

        const nextEvent = session.pendingProcessEvents[session.pendingProcessEventIndex];
        if (!nextEvent) {
          session.pendingProcessEvents = [];
          session.pendingProcessEventIndex = 0;
          session.processEventDrainRunning = false;
          return { type: "idle" } as const;
        }

        session.pendingProcessEventIndex += 1;
        if (session.pendingProcessEventIndex >= session.pendingProcessEvents.length) {
          session.pendingProcessEvents = [];
          session.pendingProcessEventIndex = 0;
        }

        if (nextEvent.type !== "exit") {
          const sanitized = terminalOutputChunk(session.pending, nextEvent);
          if (!sanitized) return { type: "deferred" } as const;
          if (sanitized.visibleText.length > 0) {
            session.history.append(sanitized.visibleText);
          }
          const eventStamp = advanceEventSequence(session);

          return {
            type: "output",
            threadId: session.threadId,
            terminalId: session.terminalId,
            sequence: eventStamp.sequence,
            history: sanitized.visibleText.length > 0 ? session.history : null,
            data: sanitized.data,
            fallbackData: sanitized.fallbackData,
          } as const;
        }

        const process = session.process;
        cleanupProcessHandles(session);
        session.history.finish();
        session.process = null;
        session.pid = null;
        session.hasRunningSubprocess = false;
        session.childCommandLabel = null;
        session.status = "exited";
        session.pending = emptyPending();
        session.pendingProcessEvents = [];
        session.pendingProcessEventIndex = 0;
        session.processEventDrainRunning = false;
        session.exitCode = Number.isInteger(nextEvent.event.exitCode)
          ? nextEvent.event.exitCode
          : null;
        session.exitSignal = Number.isInteger(nextEvent.event.signal)
          ? nextEvent.event.signal
          : null;
        const eventStamp = advanceEventSequence(session);

        return {
          type: "exit",
          process,
          threadId: session.threadId,
          terminalId: session.terminalId,
          sequence: eventStamp.sequence,
          exitCode: session.exitCode,
          exitSignal: session.exitSignal,
        } as const;
      });

      if (action.type === "deferred") continue;
      if (action.type === "idle") {
        return;
      }

      if (action.type === "output") {
        if (action.history !== null) {
          yield* queuePersist(action.threadId, action.terminalId, action.history);
        }

        yield* publishEvent(
          {
            type: "output",
            threadId: action.threadId,
            terminalId: action.terminalId,
            sequence: action.sequence,
            data: action.data,
          },
          action.fallbackData,
        );
        continue;
      }

      yield* clearKillFiber(action.process);
      yield* unregisterTerminal({
        threadId: action.threadId,
        terminalId: action.terminalId,
      });
      yield* publishEvent({
        type: "exited",
        threadId: action.threadId,
        terminalId: action.terminalId,
        sequence: action.sequence,
        exitCode: action.exitCode,
        exitSignal: action.exitSignal,
      });
      yield* tellCommandEnd(session);
      yield* evictInactiveSessionsIfNeeded();
      return;
    }
  });

  const resizePtyProcess = (
    session: TerminalSessionState,
    process: PtyAdapter.PtyProcess,
    cols: number,
    rows: number,
  ) =>
    Effect.try({
      try: () => {
        if (session.process !== process || (session.cols === cols && session.rows === rows)) return;
        // Reserve the change in the PTY callback queue. Even a synchronous
        // redraw from resize() must follow it, and earlier output must precede it.
        const index = session.pendingProcessEvents.length;
        const startDrain = enqueueProcessEvent(session, process, {
          type: "size",
          data: sizeMark(cols, rows),
        });
        try {
          process.resize(cols, rows);
          session.cols = cols;
          session.rows = rows;
        } catch (error) {
          session.pendingProcessEvents.splice(index, 1);
          throw error;
        } finally {
          if (startDrain) runFork(drainProcessEvents(session, process));
        }
      },
      catch: (cause) =>
        new TerminalResizeError({
          threadId: session.threadId,
          terminalId: session.terminalId,
          terminalPid: process.pid,
          cols,
          rows,
          cause,
        }),
    });

  const stopProcess = Effect.fn("terminal.stopProcess")(function* (
    session: TerminalSessionState,
    nextStatus: "starting" | "exited",
  ) {
    // Mark a restart before saving history so another shell's exit cannot evict this session.
    const process = session.process;
    if (!process) {
      session.status = nextStatus;
      return;
    }

    const updatedAt = yield* nowIso;
    yield* modifyManagerState((state) => {
      cleanupProcessHandles(session);
      session.process = null;
      session.pid = null;
      session.hasRunningSubprocess = false;
      session.childCommandLabel = null;
      session.status = nextStatus;
      session.pending = emptyPending();
      session.pendingProcessEvents = [];
      session.pendingProcessEventIndex = 0;
      session.processEventDrainRunning = false;
      session.updatedAt = updatedAt;
      return [undefined, state] as const;
    });

    yield* clearKillFiber(process);
    yield* unregisterTerminal({
      threadId: session.threadId,
      terminalId: session.terminalId,
    });
    yield* startKillEscalation(process, session.threadId, session.terminalId);
    yield* tellCommandEnd(session);
  });

  const trySpawn = Effect.fn("terminal.trySpawn")(function* (
    shellCandidates: ReadonlyArray<ShellCandidate>,
    spawnEnv: NodeJS.ProcessEnv,
    session: TerminalSessionState,
    index = 0,
    lastError: PtyAdapter.PtySpawnError | null = null,
  ): Effect.fn.Return<
    { process: PtyAdapter.PtyProcess; shellLabel: string },
    PtyAdapter.PtySpawnError
  > {
    if (index >= shellCandidates.length) {
      return yield* new PtyAdapter.PtySpawnError({
        adapter: "terminal-manager",
        attemptedShells: shellCandidates.map((candidate) => formatShellCandidate(candidate)),
        ...(lastError ? { cause: lastError } : {}),
      });
    }

    const candidate = shellCandidates[index];
    if (!candidate) {
      return yield* (
        lastError ??
          new PtyAdapter.PtySpawnError({
            adapter: "terminal-manager",
            attemptedShells: [],
          })
      );
    }

    const launch = yield* agentScope
      .wrap({
        command: candidate.shell,
        args: candidate.args ?? [],
        name: "terminal",
        env: spawnEnv,
        survivesRestart: true,
      })
      .pipe(
        Effect.interruptible,
        Effect.timeoutOrElse({
          duration: "15 seconds",
          orElse: () =>
            Effect.fail(
              new PtyAdapter.PtySpawnError({
                adapter: "terminal-manager",
                shell: candidate.shell,
                cause: "Shell preparation timed out.",
              }),
            ),
        }),
      );
    const attempt = yield* Effect.result(
      options.ptyAdapter.spawn({
        shell: launch.command,
        ...(launch.args.length > 0 ? { args: [...launch.args] } : {}),
        cwd: session.cwd,
        cols: session.cols,
        rows: session.rows,
        env: spawnEnv,
      }),
    );

    if (attempt._tag === "Success") {
      return {
        process: attempt.success,
        shellLabel: formatShellCandidate(candidate),
      };
    }

    const spawnError = attempt.failure;
    if (!isRetryableShellSpawnError(spawnError)) {
      return yield* spawnError;
    }

    return yield* trySpawn(shellCandidates, spawnEnv, session, index + 1, spawnError);
  });

  const startSession = Effect.fn("terminal.startSession")(function* (
    session: TerminalSessionState,
    input: TerminalStartInput,
    eventType: "started" | "restarted",
  ) {
    yield* stopProcess(session, "starting");
    yield* Effect.annotateCurrentSpan({
      "terminal.thread_id": session.threadId,
      "terminal.id": session.terminalId,
      "terminal.event_type": eventType,
      "terminal.cwd": input.cwd,
    });

    const startingAt = yield* nowIso;
    yield* modifyManagerState((state) => {
      session.status = "starting";
      session.shellId = `${serverStart}/${++shellCount}`;
      delete session.startError;
      session.cwd = input.cwd;
      session.worktreePath = input.worktreePath ?? null;
      session.cols = input.cols;
      session.rows = input.rows;
      session.exitCode = null;
      session.exitSignal = null;
      session.hasRunningSubprocess = false;
      session.childCommandLabel = null;
      session.pendingProcessEvents = [];
      session.pendingProcessEventIndex = 0;
      session.processEventDrainRunning = false;
      session.updatedAt = startingAt;
      return [undefined, state] as const;
    });

    let ptyProcess: PtyAdapter.PtyProcess | null = null;
    let startedShell: string | null = null;

    const startResult = yield* Effect.result(
      increment(terminalSessionsTotal, { lifecycle: eventType }).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            const shellCandidates = resolveShellCandidates(shellResolver, platform, baseEnv);
            const terminalEnv = createTerminalSpawnEnv(
              baseEnv,
              session.runtimeEnv,
              platform,
              yield* HostProcess.HomeDirectory,
            );
            // A service can start without a locale, so shells count bytes instead of
            // characters. A missing Linux locale would warn on every shell launch.
            if (!terminalEnv.LC_ALL && !terminalEnv.LC_CTYPE && !terminalEnv.LANG) {
              if (platform === "darwin") terminalEnv.LC_CTYPE = "en_US.UTF-8";
              else if (
                platform === "linux" &&
                (yield* fileSystem
                  .exists("/usr/lib/locale/C.utf8/LC_CTYPE")
                  .pipe(Effect.orElseSucceed(() => false)))
              )
                terminalEnv.LC_CTYPE = "C.UTF-8";
            }
            // Append (never prepend) managed ACP agent install directories so
            // `kimi login` and friends resolve by name without shadowing any
            // system or user tool of the same name.
            if (
              options.managedBinaryCacheDir !== undefined &&
              options.managedBinaryToolsDir !== undefined
            ) {
              const managedDirectories = yield* acpRegistryManagedBinaryDirectories({
                cacheDir: options.managedBinaryCacheDir,
                toolsDir: options.managedBinaryToolsDir,
                platform,
                architecture,
              }).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
                Effect.interruptible,
                Effect.timeoutOrElse({ duration: "15 seconds", orElse: () => Effect.succeed([]) }),
              );
              if (managedDirectories.length > 0) {
                const delimiter = platform === "win32" ? ";" : ":";
                const pathKey =
                  platform === "win32"
                    ? (Object.keys(terminalEnv).find(
                        (candidate) => candidate.toLowerCase() === "path",
                      ) ?? "PATH")
                    : "PATH";
                const merged = mergePathEntries(
                  terminalEnv[pathKey],
                  managedDirectories.join(delimiter),
                  platform,
                );
                if (merged !== undefined) {
                  terminalEnv[pathKey] = merged;
                }
              }
            }
            const spawnResult = yield* trySpawn(shellCandidates, terminalEnv, session);
            ptyProcess = spawnResult.process;
            startedShell = spawnResult.shellLabel;

            const startedProcess = spawnResult.process;
            let eventsActivated = false;

            let eventStamp: ReturnType<typeof advanceEventSequence> = {
              updatedAt: session.updatedAt,
              sequence: session.eventSequence,
            };
            yield* modifyManagerState((state) => {
              session.process = startedProcess;
              session.pid = startedProcess.pid;
              session.status = "running";
              session.history.startGrid(input.cols, input.rows);
              const enqueue = (event: PendingProcessEvent) => {
                if (enqueueProcessEvent(session, startedProcess, event) && eventsActivated)
                  runFork(drainProcessEvents(session, startedProcess));
              };
              let prefix = "";
              session.unsubscribeData = startedProcess.onData((data) => {
                if (prefix || data.includes("\x1b")) {
                  data = (prefix + data).replace(PROGRAM_SIZE_MARK, "\x1b]7771;");
                  prefix = SIZE_MARK_PREFIX.exec(data.slice(-6))?.[0] ?? "";
                  if (prefix) data = data.slice(0, -prefix.length);
                }
                if (data) enqueue({ type: "output", data });
              });
              // onExit may replay an exit immediately; accept it before subscribing.
              session.unsubscribeExit = startedProcess.onExit((event) => {
                if (prefix) enqueue({ type: "output", data: prefix });
                enqueue({ type: "exit", event });
              });
              eventStamp = advanceEventSequence(session);
              return [undefined, state] as const;
            });

            yield* publishEvent({
              type: eventType,
              threadId: session.threadId,
              terminalId: session.terminalId,
              sequence: eventStamp.sequence,
              snapshot: snapshot(session),
            });
            // Publish startup before draining any events replayed during subscription.
            eventsActivated = true;
            sessionStarted.openUnsafe();
            if (session.processEventDrainRunning)
              runFork(drainProcessEvents(session, startedProcess));
          }),
        ),
      ),
    );

    if (startResult._tag === "Success") {
      return;
    }

    {
      const error = startResult.failure;
      if (ptyProcess) {
        yield* startKillEscalation(ptyProcess, session.threadId, session.terminalId);
      }

      const failure = yield* modifyManagerState((state) => {
        cleanupProcessHandles(session);
        session.status = "error";
        session.pid = null;
        session.process = null;
        session.hasRunningSubprocess = false;
        session.childCommandLabel = null;
        session.pendingProcessEvents = [];
        session.pendingProcessEventIndex = 0;
        session.processEventDrainRunning = false;
        advanceEventSequence(session);
        session.startError = {
          type: "error",
          threadId: session.threadId,
          terminalId: session.terminalId,
          sequence: session.eventSequence,
          message: error.message,
        };
        return [session.startError, state] as const;
      });
      yield* unregisterTerminal({
        threadId: session.threadId,
        terminalId: session.terminalId,
      });

      yield* evictInactiveSessionsIfNeeded();

      yield* publishEvent(failure);
      yield* Effect.logError("failed to start terminal", {
        threadId: session.threadId,
        terminalId: session.terminalId,
        cause: error,
        ...(startedShell ? { shell: startedShell } : {}),
      });
    }
  }, Effect.uninterruptible);

  const closeSession = Effect.fn("terminal.closeSession")(function* (
    threadId: string,
    terminalId: string,
    deleteHistoryOnClose: boolean,
    expectedShellId?: string,
  ) {
    const key = toSessionKey(threadId, terminalId);
    const session = yield* getSession(threadId, terminalId);
    // Another viewer may already have closed the shell and opened a new one in its place.
    if (
      expectedShellId !== undefined &&
      (Option.isNone(session) || session.value.shellId !== expectedShellId)
    )
      return;
    const closedEventSequence = Option.isSome(session) ? session.value.eventSequence + 1 : 0;

    if (Option.isSome(session)) {
      yield* stopProcess(session.value, "exited");
      yield* unregisterTerminal({ threadId, terminalId });
      yield* persistHistory(threadId, terminalId, session.value.history);
    }

    yield* flushPersist(threadId, terminalId);

    // The thread lock still owns this close even if the stopped session was evicted during the save.
    if (Option.isSome(session)) {
      yield* modifyManagerState((state) => {
        const sessions = new Map(state.sessions);
        sessions.delete(key);
        return [undefined, { ...state, sessions }] as const;
      });
      lastClosedSequence = Math.max(lastClosedSequence, closedEventSequence);
      yield* publishEvent({
        type: "closed",
        threadId,
        terminalId,
        sequence: closedEventSequence,
      });
    }

    if (deleteHistoryOnClose) {
      yield* deleteHistory(threadId, terminalId);
    }
    // Once the shell is stopped, everyone hears of it even if the client that asked has left.
  }, Effect.uninterruptible);

  const pollSubprocessActivity = Effect.fn("terminal.pollSubprocessActivity")(function* () {
    const state = yield* readManagerState;
    const runningSessions = [...state.sessions.values()].filter(
      (session): session is TerminalSessionState & { pid: number } =>
        session.status === "running" && Number.isInteger(session.pid),
    );

    if (runningSessions.length === 0) {
      return undefined;
    }

    const inspectorOption = yield* acquireSubprocessInspector.pipe(
      Effect.asSome,
      Effect.catch((reason) =>
        Effect.logWarning("failed to snapshot processes for terminal subprocess polling", {
          reason,
        }).pipe(
          Effect.as(
            Option.none<{
              readonly inspector: TerminalSubprocessInspector;
              readonly snapshotSucceeded: boolean;
            }>(),
          ),
        ),
      ),
    );

    if (Option.isNone(inspectorOption)) {
      return false;
    }

    const { inspector: subprocessInspector, snapshotSucceeded } = inspectorOption.value;

    const checkSubprocessActivity = Effect.fn("terminal.checkSubprocessActivity")(function* (
      session: TerminalSessionState & { pid: number },
    ) {
      const terminalPid = session.pid;
      const inspectResult = yield* subprocessInspector(terminalPid).pipe(
        Effect.asSome,
        Effect.catch((reason) =>
          Effect.logWarning("failed to check terminal subprocess activity", {
            threadId: session.threadId,
            terminalId: session.terminalId,
            terminalPid,
            reason,
          }).pipe(Effect.as(Option.none<TerminalSubprocessInspectResult>())),
        ),
      );

      if (Option.isNone(inspectResult)) {
        return;
      }

      const next = inspectResult.value;
      // Closed while its processes were read: registering it now would keep it for ever.
      if (session.pid !== terminalPid) return;
      yield* registerTerminalProcesses({
        threadId: session.threadId,
        terminalId: session.terminalId,
        processIds: next.processIds,
      });
      const nextChildLabel = next.hasRunningSubprocess ? next.childCommand : null;
      const event = yield* modifyManagerState((state) => {
        const liveSession: Option.Option<TerminalSessionState> = Option.fromNullishOr(
          state.sessions.get(toSessionKey(session.threadId, session.terminalId)),
        );
        if (
          Option.isNone(liveSession) ||
          liveSession.value.status !== "running" ||
          liveSession.value.pid !== terminalPid ||
          (liveSession.value.hasRunningSubprocess === next.hasRunningSubprocess &&
            liveSession.value.childCommandLabel === nextChildLabel)
        ) {
          return [Option.none(), state] as const;
        }

        liveSession.value.hasRunningSubprocess = next.hasRunningSubprocess;
        liveSession.value.childCommandLabel = nextChildLabel;
        const eventStamp = advanceEventSequence(liveSession.value);

        return [
          Option.some({
            type: "activity" as const,
            threadId: liveSession.value.threadId,
            terminalId: liveSession.value.terminalId,
            sequence: eventStamp.sequence,
            hasRunningSubprocess: next.hasRunningSubprocess,
            label: terminalWireLabel(liveSession.value),
          }),
          state,
        ] as const;
      });

      if (Option.isSome(event)) {
        yield* publishEvent(event.value);
      }

      if (session.enteredCommand === null) return;
      if (next.hasRunningSubprocess || session.enteredCommand === "new") {
        // Typed a moment ago, it may not have started yet: the next check decides.
        session.enteredCommand = "seen";
        return;
      }
      yield* tellCommandEnd(session);
    });

    yield* Effect.forEach(runningSessions, checkSubprocessActivity, {
      concurrency: "unbounded",
      discard: true,
    });
    return snapshotSucceeded;
  });

  let subprocessSnapshotFailureCount = 0;
  yield* Effect.forever(
    Effect.gen(function* () {
      // Close before reading sessions so a shell starting concurrently cannot be missed.
      sessionStarted.closeUnsafe();
      const snapshotSucceeded = yield* pollSubprocessActivity();
      if (snapshotSucceeded === undefined) {
        subprocessSnapshotFailureCount = 0;
        return yield* sessionStarted.await;
      }
      subprocessSnapshotFailureCount = snapshotSucceeded
        ? 0
        : Math.min(subprocessSnapshotFailureCount + 1, 30);
      return yield* Effect.sleep(
        subprocessSnapshotPollDelayMs(subprocessPollIntervalMs, subprocessSnapshotFailureCount),
      );
    }),
  ).pipe(Effect.forkIn(workerScope));

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      const sessions = yield* modifyManagerState(
        (state) =>
          [
            [...state.sessions.values()],
            {
              ...state,
              sessions: new Map(),
            },
          ] as const,
      );

      const cleanupSession = Effect.fn("terminal.cleanupSession")(function* (
        session: TerminalSessionState,
      ) {
        cleanupProcessHandles(session);
        if (!session.process) return;
        yield* clearKillFiber(session.process);
        yield* runKillEscalation(session.process, session.threadId, session.terminalId);
      });

      yield* Effect.forEach(sessions, cleanupSession, {
        concurrency: "unbounded",
        discard: true,
      });
    }).pipe(Effect.ignoreCause({ log: true })),
  );

  const openWithWorkspaceLease = Effect.fn("terminal.openLocked")(function* (
    input: TerminalOpenInput,
    maxHistoryBytes?: number,
  ) {
    const terminalId = input.terminalId;
    yield* assertValidCwd(input.cwd);

    const sessionKey = toSessionKey(input.threadId, terminalId);
    const existing = yield* getSession(input.threadId, terminalId);
    if (Option.isNone(existing)) {
      yield* flushPersist(input.threadId, terminalId);
      const inherited = yield* readHistory(input.threadId, terminalId);
      const history = new BoundedTerminalHistory(
        historyLineLimit,
        neutralizeInheritedHistory(
          inherited.transcript(),
          historyLineLimit,
          Math.min(historyByteLimit, DEFAULT_MAX_TERMINAL_BUFFER_BYTES),
        ),
        historyByteLimit,
      );
      const cols = input.cols ?? DEFAULT_OPEN_COLS;
      const rows = input.rows ?? DEFAULT_OPEN_ROWS;
      const session: TerminalSessionState = {
        threadId: input.threadId,
        terminalId,
        cwd: input.cwd,
        worktreePath: input.worktreePath ?? null,
        status: "starting",
        pid: null,
        history,
        pending: emptyPending(),
        pendingProcessEvents: [],
        pendingProcessEventIndex: 0,
        processEventDrainRunning: false,
        exitCode: null,
        exitSignal: null,
        updatedAt: yield* nowIso,
        eventSequence: lastClosedSequence,
        inputCount: 0,
        enteredCommand: null,
        cols,
        rows,
        process: null,
        unsubscribeData: null,
        unsubscribeExit: null,
        hasRunningSubprocess: false,
        childCommandLabel: null,
        runtimeEnv: normalizedRuntimeEnv(input.env),
      };

      const createdSession = session;
      // Once another client can see the session, finish startup even if this opener disconnects.
      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          yield* modifyManagerState((state) => {
            const sessions = new Map(state.sessions);
            sessions.set(sessionKey, createdSession);
            return [undefined, { ...state, sessions }] as const;
          });

          yield* startSession(
            session,
            {
              threadId: input.threadId,
              terminalId,
              cwd: input.cwd,
              ...(input.worktreePath !== undefined ? { worktreePath: input.worktreePath } : {}),
              cols,
              rows,
              ...(input.env ? { env: input.env } : {}),
            },
            "started",
          );
        }),
      );
      return snapshot(session, maxHistoryBytes);
    }

    return yield* reopenSession(existing.value, input, maxHistoryBytes);
  });

  /** A shell it stops is replaced even if the client that asked has left by then. */
  const reopenSession = Effect.fn("terminal.reopenSession")(function* (
    liveSession: TerminalSessionState,
    input: TerminalOpenInput,
    maxHistoryBytes?: number,
  ) {
    const terminalId = input.terminalId;
    const nextRuntimeEnv = normalizedRuntimeEnv(input.env);
    const currentRuntimeEnv = liveSession.runtimeEnv;
    const targetCols = input.cols ?? liveSession.cols;
    const targetRows = input.rows ?? liveSession.rows;
    const runtimeEnvChanged = !Equal.equals(currentRuntimeEnv, nextRuntimeEnv);
    const nextWorktreePath =
      input.worktreePath !== undefined ? (input.worktreePath ?? null) : liveSession.worktreePath;
    const launchContextChanged =
      liveSession.cwd !== input.cwd ||
      runtimeEnvChanged ||
      liveSession.worktreePath !== nextWorktreePath;

    if (launchContextChanged || liveSession.status === "exited" || liveSession.status === "error") {
      yield* stopProcess(liveSession, "starting");
      liveSession.cwd = input.cwd;
      liveSession.runtimeEnv = nextRuntimeEnv;
      liveSession.worktreePath = nextWorktreePath;
      liveSession.history.clear();
      liveSession.pending = emptyPending();
      liveSession.pendingProcessEvents = [];
      liveSession.pendingProcessEventIndex = 0;
      liveSession.processEventDrainRunning = false;
      yield* persistHistory(liveSession.threadId, liveSession.terminalId, liveSession.history);
    }

    if (!liveSession.process) {
      yield* startSession(
        liveSession,
        {
          threadId: input.threadId,
          terminalId,
          cwd: input.cwd,
          worktreePath: liveSession.worktreePath,
          cols: targetCols,
          rows: targetRows,
          ...(input.env ? { env: input.env } : {}),
        },
        "started",
      );
      return snapshot(liveSession, maxHistoryBytes);
    }

    if (liveSession.cols !== targetCols || liveSession.rows !== targetRows) {
      yield* resizePtyProcess(liveSession, liveSession.process, targetCols, targetRows);
    }

    return snapshot(liveSession, maxHistoryBytes);
  }, Effect.uninterruptible);

  const openLocked = (input: TerminalOpenInput, maxHistoryBytes?: number) =>
    withWorkspaceLease(
      path.resolve(input.worktreePath ?? input.cwd),
      openWithWorkspaceLease(input, maxHistoryBytes),
    );

  const open: TerminalManager["Service"]["open"] = (input) =>
    withThreadLock(
      input.threadId,
      resolveLaunchInputEnvironment(input).pipe(Effect.flatMap((resolved) => openLocked(resolved))),
    );

  const openOrAttachForStream = (input: TerminalAttachInput) =>
    withThreadLock(
      input.threadId,
      Effect.gen(function* () {
        const terminalId = input.terminalId;
        const existing = yield* getSession(input.threadId, terminalId);

        if (Option.isNone(existing)) {
          if (!input.cwd) {
            return yield* new TerminalSessionLookupError({
              threadId: input.threadId,
              terminalId,
            });
          }

          const resolvedInput = yield* resolveLaunchInputEnvironment({
            ...input,
            terminalId,
            cwd: input.cwd,
          });
          return yield* openLocked(resolvedInput, input.maxHistoryBytes);
        }

        const session = existing.value;
        const targetCols = input.cols ?? session.cols;
        const targetRows = input.rows ?? session.rows;

        if (!session.process && input.cwd && input.restartIfNotRunning === true) {
          const resolvedInput = yield* resolveLaunchInputEnvironment({
            ...input,
            terminalId,
            cwd: input.cwd,
          });
          return yield* openLocked(resolvedInput, input.maxHistoryBytes);
        }

        if (
          session.process &&
          session.status === "running" &&
          (session.cols !== targetCols || session.rows !== targetRows)
        ) {
          // With nobody left to answer, keep the resize and its redraw (including
          // any queries) in live output, after the reconnecting viewer's snapshot.
          const viewers = sessionEventListeners.get(toSessionKey(input.threadId, terminalId));
          const beforeResize =
            viewers && [...viewers].some((listener) => listener.viewer !== "observer")
              ? undefined
              : snapshot(session, input.maxHistoryBytes);
          yield* resizePtyProcess(session, session.process, targetCols, targetRows);
          if (beforeResize) return beforeResize;
        }

        return snapshot(session, input.maxHistoryBytes);
      }),
    );

  const readAllTerminalMetadata = () =>
    readManagerState.pipe(
      Effect.map((state) =>
        [...state.sessions.values()]
          .map(summary)
          .sort(
            (left, right) =>
              right.updatedAt.localeCompare(left.updatedAt) ||
              left.threadId.localeCompare(right.threadId) ||
              left.terminalId.localeCompare(right.terminalId),
          ),
      ),
    );

  const readTerminalMetadata = (input: {
    readonly threadId: string;
    readonly terminalId: string;
  }) =>
    getSession(input.threadId, input.terminalId).pipe(
      Effect.map((session) => (Option.isSome(session) ? summary(session.value) : null)),
    );

  const subscribe: TerminalManager["Service"]["subscribe"] = (listener) =>
    Effect.sync(() => {
      terminalEventListeners.add(listener);
      return () => {
        terminalEventListeners.delete(listener);
      };
    });

  const subscribeSession = (threadId: string, terminalId: string, listener: SessionListener) =>
    Effect.sync(() => {
      const key = toSessionKey(threadId, terminalId);
      let listeners = sessionEventListeners.get(key);
      if (listeners === undefined) {
        listeners = new Set();
        sessionEventListeners.set(key, listeners);
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          sessionEventListeners.delete(key);
        }
      };
    });

  const subscribeCommandEnd: TerminalManager["Service"]["subscribeCommandEnd"] = (listener) =>
    Effect.sync(() => {
      commandEndListeners.add(listener);
      return () => {
        commandEndListeners.delete(listener);
      };
    });

  const withinHistoryBudget = (
    value: TerminalSessionSnapshot,
    maxHistoryBytes: number | undefined,
  ): TerminalSessionSnapshot => {
    if (maxHistoryBytes === undefined) return value;
    const { history } = value;
    const kept = retainedTerminalHistory(history, maxHistoryBytes);
    if (kept.length === history.length) return value;
    const dropped = history.slice(0, history.length - kept.length);
    return { ...value, history: terminalModesAfter(dropped) + kept };
  };

  const current: TerminalManager["Service"]["current"] = (input, read) =>
    Effect.sync(() => {
      const session = SynchronizedRef.getUnsafe(managerStateRef).sessions.get(
        toSessionKey(input.threadId, input.terminalId),
      );
      return read(session === undefined ? null : snapshot(session, input.maxHistoryBytes));
    });

  const streamSession = (
    input: TerminalObserveInput,
    initial: Effect.Effect<TerminalSessionSnapshot, TerminalError>,
    send: (event: TerminalAttachStreamEvent) => Effect.Effect<void>,
    viewer: Viewer,
  ) => {
    const { maxHistoryBytes } = input;
    const listener =
      maxHistoryBytes === undefined
        ? send
        : (event: TerminalAttachStreamEvent) =>
            "snapshot" in event
              ? send({ ...event, snapshot: withinHistoryBudget(event.snapshot, maxHistoryBytes) })
              : send(event);
    let unsubscribe: (() => void) | null = null;

    return Effect.gen(function* () {
      const bufferedEvents: TerminalEvent[] = [];
      let deliverLive = false;

      // A query during open may be in the snapshot, which cannot answer it.
      // Leave it with the existing renderer until the new one gets live output.
      const subscription: SessionListener = {
        viewer: "observer",
        send: (event) => {
          if (event.threadId !== input.threadId || event.terminalId !== input.terminalId) {
            return Effect.void;
          }

          if (!deliverLive) {
            bufferedEvents.push(event);
            return Effect.void;
          }

          const attachEvent = terminalEventToAttachEvent(event);
          return attachEvent ? listener(attachEvent) : Effect.void;
        },
      };
      unsubscribe = yield* subscribeSession(input.threadId, input.terminalId, subscription);

      const initialSnapshot = yield* initial;
      subscription.viewer = viewer;
      // A snapshot carries the failed status but not the message. Its sequence already
      // includes the error event, so the buffered events below cannot supply it.
      const failed =
        initialSnapshot.status === "error"
          ? Option.getOrNull(yield* getSession(input.threadId, input.terminalId))
          : null;
      const startError =
        failed?.eventSequence === initialSnapshot.sequence ? failed?.startError : null;

      yield* send({
        type: "snapshot",
        snapshot: initialSnapshot,
      });
      if (startError) yield* listener(startError);

      for (const event of bufferedEvents) {
        if (isDuplicateAttachSnapshotEvent(event, initialSnapshot)) {
          continue;
        }

        const attachEvent = terminalEventToAttachEvent(event);
        if (attachEvent) {
          yield* listener(attachEvent);
        }
      }

      deliverLive = true;
      return () => {
        unsubscribe?.();
        unsubscribe = null;
      };
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.flatMap(
          Effect.sync(() => {
            unsubscribe?.();
            unsubscribe = null;
          }),
          () => Effect.failCause(cause),
        ),
      ),
    );
  };

  const attachStream: TerminalManager["Service"]["attachStream"] = (input, listener) =>
    streamSession(
      input,
      openOrAttachForStream(input),
      listener,
      input.fallbackReplies ? "fallback" : "primary",
    );

  const observeStream: TerminalManager["Service"]["observeStream"] = (input, listener) =>
    streamSession(
      input,
      withThreadLock(
        input.threadId,
        requireSession(input.threadId, input.terminalId).pipe(
          Effect.map((session) => snapshot(session, input.maxHistoryBytes)),
        ),
      ),
      listener,
      "observer",
    );

  const metadataEventFromTerminalEvent = (
    event: TerminalEvent,
  ): Effect.Effect<TerminalMetadataStreamEvent | null> => {
    if (!shouldPublishTerminalMetadataEvent(event)) {
      return Effect.succeed(null);
    }

    if (event.type === "closed") {
      return Effect.succeed({
        type: "remove" as const,
        threadId: event.threadId,
        terminalId: event.terminalId,
      });
    }

    return readTerminalMetadata({
      threadId: event.threadId,
      terminalId: event.terminalId,
    }).pipe(
      Effect.map((terminal) =>
        terminal
          ? {
              type: "upsert" as const,
              terminal,
            }
          : null,
      ),
    );
  };

  const offerMetadataEvent = (
    listener: (event: TerminalMetadataStreamEvent) => Effect.Effect<void>,
    event: TerminalEvent,
  ) =>
    metadataEventFromTerminalEvent(event).pipe(
      Effect.flatMap((metadataEvent) => (metadataEvent ? listener(metadataEvent) : Effect.void)),
    );

  const subscribeMetadata: TerminalManager["Service"]["subscribeMetadata"] = (listener) => {
    let unsubscribe: (() => void) | null = null;

    return Effect.gen(function* () {
      const bufferedEvents: TerminalEvent[] = [];
      let deliverLive = false;

      unsubscribe = yield* subscribe((event) => {
        if (!deliverLive) {
          bufferedEvents.push(event);
          return Effect.void;
        }

        return offerMetadataEvent(listener, event);
      });

      const terminals = yield* readAllTerminalMetadata();
      yield* listener({
        type: "snapshot",
        terminals,
        serverStart,
      });

      for (const event of bufferedEvents) {
        yield* offerMetadataEvent(listener, event);
      }

      deliverLive = true;
      return () => {
        unsubscribe?.();
        unsubscribe = null;
      };
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.flatMap(
          Effect.sync(() => {
            unsubscribe?.();
            unsubscribe = null;
          }),
          () => Effect.failCause(cause),
        ),
      ),
    );
  };

  const write: TerminalManager["Service"]["write"] = Effect.fn("terminal.write")(function* (input) {
    const terminalId = input.terminalId;
    const session = yield* requireSession(input.threadId, terminalId);
    if (input.expectedShellId !== undefined && input.expectedShellId !== session.shellId) {
      return yield* new TerminalSessionLookupError({ threadId: input.threadId, terminalId });
    }
    if (input.replyToShellId !== undefined && input.replyToShellId !== session.shellId) return;
    const process = session.process;
    if (!process || session.status !== "running") {
      if (session.status === "exited") return;
      return yield* new TerminalNotRunningError({
        threadId: input.threadId,
        terminalId,
      });
    }
    session.inputCount += 1;
    if (/[\r\n]/u.test(input.data)) session.enteredCommand = "new";
    yield* Effect.try({
      try: () => process.write(input.data),
      catch: (cause) =>
        new TerminalWriteError({
          threadId: input.threadId,
          terminalId,
          terminalPid: process.pid,
          cause,
        }),
    });
  });

  const resizeLocked = Effect.fn("terminal.resize")(function* (input: TerminalResizeInput) {
    const session = yield* getSession(input.threadId, input.terminalId);
    // ResizeObserver traffic can already be in flight when the UI closes the session.
    if (Option.isNone(session)) {
      return;
    }
    const process = session.value.process;
    if (!process || session.value.status !== "running") {
      return;
    }
    yield* resizePtyProcess(session.value, process, input.cols, input.rows);
  });

  const resize: TerminalManager["Service"]["resize"] = (input) =>
    withThreadLock(input.threadId, resizeLocked(input));

  const clear: TerminalManager["Service"]["clear"] = (input) =>
    withThreadLock(
      input.threadId,
      Effect.gen(function* () {
        const terminalId = input.terminalId;
        const session = yield* requireSession(input.threadId, terminalId);
        // What the shell still has in line goes on: the rest of a sequence, or its exit.
        session.history.clearText();
        const eventStamp = advanceEventSequence(session);
        // Told before the wait for the disk: a client drops all it has by then, and what is
        // printed during that wait comes after.
        yield* publishEvent({
          type: "cleared",
          threadId: input.threadId,
          terminalId,
          sequence: eventStamp.sequence,
        });
        yield* persistHistory(input.threadId, terminalId, session.history);
      }),
    );

  const restartResolved = (input: TerminalRestartInput) =>
    Effect.gen(function* () {
      yield* increment(terminalRestartsTotal, { scope: "thread" });
      const terminalId = input.terminalId;
      const sessionKey = toSessionKey(input.threadId, terminalId);
      const existingSession = yield* getSession(input.threadId, terminalId);
      let session: TerminalSessionState;
      if (Option.isNone(existingSession)) {
        const cols = input.cols ?? DEFAULT_OPEN_COLS;
        const rows = input.rows ?? DEFAULT_OPEN_ROWS;
        session = {
          threadId: input.threadId,
          terminalId,
          cwd: input.cwd,
          worktreePath: input.worktreePath ?? null,
          status: "starting",
          pid: null,
          history: new BoundedTerminalHistory(historyLineLimit, "", historyByteLimit),
          pending: emptyPending(),
          pendingProcessEvents: [],
          pendingProcessEventIndex: 0,
          processEventDrainRunning: false,
          exitCode: null,
          exitSignal: null,
          updatedAt: yield* nowIso,
          eventSequence: lastClosedSequence,
          inputCount: 0,
          enteredCommand: null,
          cols,
          rows,
          process: null,
          unsubscribeData: null,
          unsubscribeExit: null,
          hasRunningSubprocess: false,
          childCommandLabel: null,
          runtimeEnv: normalizedRuntimeEnv(input.env),
        };
        const createdSession = session;
        yield* modifyManagerState((state) => {
          const sessions = new Map(state.sessions);
          sessions.set(sessionKey, createdSession);
          return [undefined, { ...state, sessions }] as const;
        });
      } else {
        session = existingSession.value;
        yield* stopProcess(session, "starting");
        session.cwd = input.cwd;
        session.worktreePath = input.worktreePath ?? null;
        session.runtimeEnv = normalizedRuntimeEnv(input.env);
      }

      const cols = input.cols ?? session.cols;
      const rows = input.rows ?? session.rows;

      session.history.clear();
      session.pending = emptyPending();
      session.pendingProcessEvents = [];
      session.pendingProcessEventIndex = 0;
      session.processEventDrainRunning = false;
      yield* persistHistory(input.threadId, terminalId, session.history);
      yield* startSession(
        session,
        {
          threadId: input.threadId,
          terminalId,
          cwd: input.cwd,
          ...(input.worktreePath !== undefined ? { worktreePath: input.worktreePath } : {}),
          cols,
          rows,
          ...(input.env ? { env: input.env } : {}),
        },
        "restarted",
      );
      return snapshot(session);
    });

  const restart: TerminalManager["Service"]["restart"] = (input) =>
    withThreadLock(
      input.threadId,
      resolveLaunchInputEnvironment(input).pipe(
        Effect.flatMap((resolved) =>
          withWorkspaceLease(
            path.resolve(resolved.worktreePath ?? resolved.cwd),
            assertValidCwd(resolved.cwd).pipe(
              // As when opening: the old shell is gone by then, so the new one always follows.
              Effect.andThen(Effect.uninterruptible(restartResolved(resolved))),
            ),
          ),
        ),
      ),
    );

  const close: TerminalManager["Service"]["close"] = (input) =>
    withThreadLock(
      input.threadId,
      Effect.gen(function* () {
        if (input.terminalId) {
          yield* closeSession(
            input.threadId,
            input.terminalId,
            input.deleteHistory === true,
            input.expectedShellId,
          );
          return;
        }

        if (input.expectedShellId !== undefined) return;
        const threadSessions = yield* sessionsForThread(input.threadId);
        yield* Effect.forEach(
          threadSessions,
          (session) => closeSession(input.threadId, session.terminalId, false),
          { discard: true },
        );

        if (input.deleteHistory) {
          yield* deleteAllHistoryForThread(input.threadId);
        }
      }).pipe(Effect.uninterruptible),
    );

  const closeIdle: TerminalManager["Service"]["closeIdle"] = (input) =>
    withThreadLock(
      input.threadId,
      Effect.gen(function* () {
        const running = (yield* sessionsForThread(input.threadId)).filter(
          (session): session is TerminalSessionState & { pid: number } =>
            session.status === "running" &&
            Number.isInteger(session.pid) &&
            (input.terminalId === undefined || session.terminalId === input.terminalId),
        );
        if (running.length === 0) return;
        // A command started during the process check can miss the snapshot,
        // but its input or echo still lands. Both counters only grow, so the
        // sum changes when either one does.
        const activityMark = (session: TerminalSessionState) =>
          session.eventSequence + session.inputCount;
        const marks = new Map(
          running.map((session) => [session.terminalId, activityMark(session)]),
        );
        // Inspect now instead of trusting the last poll, so a command started
        // since then keeps its terminal.
        const { inspector } = yield* acquireSubprocessInspector;
        yield* Effect.forEach(
          running,
          (session) =>
            inspector(session.pid).pipe(
              Effect.flatMap((result) =>
                result.hasRunningSubprocess ||
                activityMark(session) !== marks.get(session.terminalId)
                  ? Effect.void
                  : closeSession(input.threadId, session.terminalId, false),
              ),
            ),
          { discard: true },
        );
      }),
    ).pipe(
      // The process check failed, so every terminal stays open.
      Effect.catch((error) =>
        Effect.logWarning("failed to close idle terminals", {
          threadId: input.threadId,
          error: error.message,
        }),
      ),
    );

  return TerminalManager.of({
    open,
    attachStream,
    observeStream,
    current,
    write,
    resize,
    clear,
    restart,
    close,
    closeIdle,
    subscribe,
    subscribeMetadata,
    subscribeCommandEnd,
    hasOpenInWorkspace: (directory) =>
      Effect.gen(function* () {
        // Canonical on-disk names on both sides, a missing tail resolved through its deepest
        // existing folder. A path that cannot be resolved might be inside: answer yes.
        const workspace = yield* resolveDeepestRealPath(directory, path);
        if (workspace === null) return true;
        const state = yield* SynchronizedRef.get(managerStateRef);
        for (const session of state.sessions.values()) {
          if (session.status !== "starting" && session.status !== "running") continue;
          for (const candidate of [session.cwd, session.worktreePath]) {
            if (candidate === null) continue;
            const canonical = yield* resolveDeepestRealPath(candidate, path);
            if (canonical === null) return true;
            const relative = path.relative(workspace, canonical);
            if (
              relative !== ".." &&
              !relative.startsWith(`..${path.sep}`) &&
              !path.isAbsolute(relative)
            )
              return true;
          }
        }
        return false;
      }),
    hasRunningThreadCommand: (threadId) =>
      sessionsForThread(threadId).pipe(
        Effect.map((sessions) =>
          sessions.some((session) => session.status === "running" && session.hasRunningSubprocess),
        ),
      ),
    hasBusyTerminal: SynchronizedRef.get(managerStateRef).pipe(
      Effect.map((state) =>
        [...state.sessions.values()].some(
          (session) => session.status === "running" && session.hasRunningSubprocess,
        ),
      ),
    ),
  });
});

export const layer = Layer.effect(TerminalManager, make()).pipe(Layer.provide(ProcessRunner.layer));
