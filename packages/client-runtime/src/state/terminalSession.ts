import type {
  EnvironmentId,
  TerminalAttachStreamEvent,
  TerminalMetadataStreamEvent,
  TerminalSessionSnapshot,
  TerminalSummary,
  ThreadId,
} from "@t3tools/contracts";
import { DEFAULT_MAX_TERMINAL_BUFFER_BYTES } from "@t3tools/contracts";
import {
  appendOutput,
  clearOutput,
  EMPTY_TERMINAL_OUTPUT_STATE,
  resetOutput,
  type TerminalOutputState,
} from "./terminalOutput.ts";

export {
  INITIAL_TERMINAL_OUTPUT_CURSOR,
  readTerminalOutputUpdate,
  terminalOutputText,
  type TerminalOutputCursor,
  type TerminalOutputState,
  type TerminalOutputUpdate,
} from "./terminalOutput.ts";
export { DEFAULT_MAX_TERMINAL_BUFFER_BYTES } from "@t3tools/contracts";

export interface TerminalSessionState extends TerminalBufferState {
  readonly summary: TerminalSummary | null;
  readonly hasRunningSubprocess: boolean;
}

export interface TerminalBufferState {
  readonly output: TerminalOutputState;
  readonly status: TerminalSessionSnapshot["status"] | "closed";
  readonly exitCode: number | null;
  readonly exitSignal: number | null;
  readonly error: string | null;
  readonly updatedAt: string | null;
  readonly version: number;
  readonly shellId?: string | undefined;
  readonly lifecycleVersion: number;
}

export interface KnownTerminalSessionTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly terminalId: string;
}

export interface KnownTerminalSession {
  readonly target: KnownTerminalSessionTarget;
  readonly state: TerminalSessionState;
}

export function selectRunningSubprocessTerminalIds(
  sessions: ReadonlyArray<KnownTerminalSession>,
): ReadonlyArray<string> {
  return sessions
    .filter((session) => session.state.hasRunningSubprocess)
    .map((session) => session.target.terminalId);
}

export const EMPTY_TERMINAL_BUFFER_STATE = Object.freeze<TerminalBufferState>({
  output: EMPTY_TERMINAL_OUTPUT_STATE,
  status: "closed",
  exitCode: null,
  exitSignal: null,
  error: null,
  updatedAt: null,
  version: 0,
  lifecycleVersion: 0,
});

export const EMPTY_TERMINAL_SESSION_STATE = Object.freeze<TerminalSessionState>({
  ...EMPTY_TERMINAL_BUFFER_STATE,
  summary: null,
  hasRunningSubprocess: false,
});

let terminalAttachGeneration = 0;

/** A reinstalled attach stream must not reuse an old renderer's output cursor. */
export function nextTerminalAttachSeedState(): TerminalBufferState {
  return {
    ...EMPTY_TERMINAL_BUFFER_STATE,
    output: {
      ...EMPTY_TERMINAL_OUTPUT_STATE,
      generation: ++terminalAttachGeneration,
    },
  };
}

function latestTimestamp(left: string | null, right: string | null): string | null {
  if (left === null) return right;
  if (right === null) return left;
  return Date.parse(left) >= Date.parse(right) ? left : right;
}

export function combineTerminalSessionState(
  summary: TerminalSummary | null,
  buffer: TerminalBufferState,
): TerminalSessionState {
  return {
    ...buffer,
    summary,
    status: buffer.version > 0 ? buffer.status : (summary?.status ?? buffer.status),
    exitCode: buffer.version > 0 ? buffer.exitCode : (summary?.exitCode ?? null),
    exitSignal: buffer.version > 0 ? buffer.exitSignal : (summary?.exitSignal ?? null),
    hasRunningSubprocess: summary?.hasRunningSubprocess ?? false,
    updatedAt: latestTimestamp(summary?.updatedAt ?? null, buffer.updatedAt),
  };
}

export function applyTerminalAttachStreamEvent(
  current: TerminalBufferState,
  event: TerminalAttachStreamEvent,
  maxBufferBytes = DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
): TerminalBufferState {
  switch (event.type) {
    case "snapshot":
    case "restarted": {
      const { snapshot } = event;
      // Keep the lifecycle signal for older servers without stable shell IDs.
      const shellId =
        snapshot.shellId ?? (snapshot.pid === null ? current.shellId : `pid/${snapshot.pid}`);
      const changed =
        event.type === "restarted" ||
        (current.version > 0 && (!snapshot.shellId || current.shellId !== shellId));
      return {
        shellId,
        output: resetOutput(current.output, snapshot.history, maxBufferBytes),
        status: snapshot.status,
        exitCode: snapshot.exitCode,
        exitSignal: snapshot.exitSignal,
        error: null,
        updatedAt: snapshot.updatedAt,
        version: current.version + 1,
        lifecycleVersion: current.lifecycleVersion + Number(changed),
      };
    }
    case "output":
      return {
        ...current,
        output: appendOutput(current.output, event.data, maxBufferBytes),
        status: current.status === "closed" ? "running" : current.status,
        error: null,
        version: current.version + 1,
      };
    case "cleared":
      return {
        ...current,
        output: clearOutput(current.output),
        error: null,
        version: current.version + 1,
      };
    case "exited":
      return {
        ...current,
        status: "exited",
        exitCode: event.exitCode,
        exitSignal: event.exitSignal,
        error: null,
        version: current.version + 1,
      };
    case "closed":
      return {
        ...current,
        status: "closed",
        exitCode: null,
        exitSignal: null,
        error: null,
        version: current.version + 1,
      };
    case "error":
      return {
        ...current,
        status: "error",
        error: event.message,
        version: current.version + 1,
      };
    case "activity":
      return current;
  }
}

const serverStarts = new WeakMap<ReadonlyArray<TerminalSummary>, string>();

/**
 * Which start of the server a list of its terminals is from, or null when it does not say. A
 * terminal missing from a later list of the same start was ended; after a restart all are missing.
 */
export function terminalListServerStart(
  terminals: ReadonlyArray<TerminalSummary> | null,
): string | null {
  return (terminals && serverStarts.get(terminals)) ?? null;
}

export function applyTerminalMetadataStreamEvent(
  current: ReadonlyArray<TerminalSummary>,
  event: TerminalMetadataStreamEvent,
): ReadonlyArray<TerminalSummary> {
  const next = applyTerminalListEvent(current, event);
  const serverStart =
    event.type === "snapshot" ? event.serverStart : (terminalListServerStart(current) ?? undefined);
  if (serverStart !== undefined) serverStarts.set(next, serverStart);
  return next;
}

function applyTerminalListEvent(
  current: ReadonlyArray<TerminalSummary>,
  event: TerminalMetadataStreamEvent,
): ReadonlyArray<TerminalSummary> {
  if (event.type === "snapshot") {
    return event.terminals;
  }
  if (event.type === "remove") {
    return current.filter(
      (terminal) =>
        terminal.threadId !== event.threadId || terminal.terminalId !== event.terminalId,
    );
  }
  const next = current.filter(
    (terminal) =>
      terminal.threadId !== event.terminal.threadId ||
      terminal.terminalId !== event.terminal.terminalId,
  );
  return [...next, event.terminal];
}
