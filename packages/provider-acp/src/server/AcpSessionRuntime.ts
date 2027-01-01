// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpClient from "effect-acp/client";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpProtocol from "effect-acp/protocol";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import {
  agentExitWasSigkill,
  AgentScope,
  AgentScopeThreadId,
  RAISE_OOM_SCORE_LINE,
} from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";
import {
  linuxProcStatFields,
  makeLinuxCommandStdin,
  type LinuxCommandStdin,
} from "./linuxCommandStdin.ts";
import { appendAcpStderrTail, sanitizeAcpStderrExcerpt } from "./stderr.ts";
import {
  collectSessionConfigOptionValues,
  decideToolCallUpdateEmission,
  extractModelConfigId,
  findModelConfigOption,
  findSessionConfigOption,
  mergeToolCallState,
  toolCallProgressLength,
  parseSessionModeState,
  parseSessionUpdateEvent,
  sessionUpdateCountsAsLoadReplayActivity,
  sessionUpdateIsReplay,
  waitForSessionLoadReplayIdle,
  type SessionLoadGate,
  type AcpParsedSessionEvent,
  type AcpSessionModeState,
  type AcpToolCallState,
} from "./runtimeModel.ts";

const MAX_SHOWN_TOOL_CALL_IDS = 256;

interface AcpToolCallTrackedState {
  readonly state: AcpToolCallState;
  readonly lastEmittedDetailLength: number | undefined;
  readonly lastEmittedAtMs: number | undefined;
  readonly skippedSinceEmit: number;
}

function formatConfigOptionValue(value: string | boolean): string {
  return JSON.stringify(value);
}

export interface AcpSessionEventStreamBarrier {
  readonly _tag: "EventStreamBarrier";
  readonly acknowledge: Deferred.Deferred<void>;
}

export type AcpSessionRuntimeEvent =
  | AcpParsedSessionEvent
  | AcpSessionEventStreamBarrier
  | {
      readonly _tag: "ConnectionTerminated";
      readonly error: EffectAcpErrors.AcpError;
    };

// A live agent can read the startup request without ever answering it.
const startupRequestTimeout = Duration.seconds(90);
const defaultSessionLoadTimeout = Duration.seconds(90);
const defaultSessionLoadReplayIdleGap = Duration.seconds(2);
const defaultCancelTimeout = Duration.seconds(15);
const maxStartupMetadataUpdates = 32;
// Antigravity can emit an accepted 16 KiB Google authorization URL on stderr.
const maxStderrChunkLength = 32_768;

export interface AcpSpawnInput {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly extendEnv?: boolean;
  readonly shell?: false;
}

type HttpMcpServer = Extract<
  EffectAcpSchema.McpServer,
  { readonly url: string; readonly type: "http" }
>;
const isHttpMcpServer = (server: EffectAcpSchema.McpServer): server is HttpMcpServer =>
  "type" in server && server.type === "http";

export interface AcpSessionRuntimeOptions {
  readonly acceptsUnadvertisedHttpMcp?: boolean;
  /** The stdio entry an http server becomes for an agent that takes only stdio ones (Hermes). */
  readonly bridgeHttpMcpServer?: ((server: HttpMcpServer) => EffectAcpSchema.McpServer) | undefined;
  readonly spawn: AcpSpawnInput;
  readonly cwd: string;
  readonly resumeSessionId?: string;
  readonly resumeMethod?: "load" | "resume";
  readonly sessionLoadTimeout?: Duration.Input;
  readonly sessionLoadReplayIdleGap?: Duration.Input;
  // Treat replay going quiet as loaded, for agents whose session/load may never reply.
  readonly sessionLoadReplayIdleReadiness?: boolean;
  readonly interruptPromptOnCancel?: boolean;
  /** Optional provider metadata forwarded on `session/cancel`. */
  readonly cancelMeta?: EffectAcpSchema.CancelNotification["_meta"];
  /** Optional provider metadata forwarded on `initialize`. */
  readonly initializeMeta?: EffectAcpSchema.InitializeRequest["_meta"];
  readonly ownDetachedProcessGroup?: boolean;
  readonly ownDescendantProcessGroups?: boolean;
  readonly watchLinuxCommandStdin?: boolean;
  readonly processGroupPlatform?: NodeJS.Platform;
  readonly processGroupTerminationGrace?: Duration.Input;
  readonly windowsProcessTreeTerminator?: (
    pid: number,
  ) => Effect.Effect<void, AcpProcessGroupTerminationError>;
  readonly posixProcessTreeController?: AcpPosixProcessTreeController;
  readonly linuxCgroupController?: AcpLinuxCgroupController | null;
  /** Native cancellation waits for the prompt response and the getEvents consumer to drain. */
  readonly cancelBehavior?: "interrupt" | "wait-for-prompt";
  readonly cancelTimeout?: Duration.Input;
  readonly clientCapabilities?: EffectAcpSchema.InitializeRequest["clientCapabilities"];
  readonly clientInfo: {
    readonly name: string;
    readonly title?: string;
    readonly version: string;
  };
  readonly authMethodId?: string;
  /**
   * Call `authenticate` right after `initialize` instead of waiting for an
   * auth-required error. Antigravity selects its credential source (Google
   * account vs API key) from the method, so the session must not open first.
   */
  readonly authenticateEagerly?: boolean;
  readonly mcpServers?: ReadonlyArray<EffectAcpSchema.McpServer>;
  /** Negotiate transport metadata once the agent's actual version is known. */
  readonly mapMcpServers?: (
    servers: ReadonlyArray<EffectAcpSchema.McpServer>,
    agent: EffectAcpSchema.InitializeResponse,
  ) => ReadonlyArray<EffectAcpSchema.McpServer>;
  /** Extra workspace roots the agent may read and write besides `cwd`. */
  readonly additionalDirectories?: ReadonlyArray<string>;
  /** Transforms provider stdout before protocol parsing and protocol logging. */
  readonly transformStdout?: EffectAcpClient.AcpClientOptions["transformStdout"];
  /** Normalizes provider-specific fields before notification queues or runtime state retain them. */
  readonly transformSessionUpdate?: (
    notification: EffectAcpSchema.SessionNotification,
  ) => EffectAcpSchema.SessionNotification;
  /** Receives bounded stderr chunks. Redact secrets before logging. A failure closes the runtime. */
  readonly onStderr?: (text: string) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  /** Disable only for non-interactive discovery that must surface auth-required immediately. */
  readonly authenticateOnAuthRequired?: boolean;
  /** Observes the normalized handshake before any session setup or authentication retry. */
  readonly onInitialized?: (
    result: EffectAcpSchema.InitializeResponse,
  ) => Effect.Effect<void, never>;
  readonly acpMcpServers?: ReadonlyArray<EffectAcpSchema.McpServer>;
  readonly requestLogger?: (event: AcpSessionRequestLogEvent) => Effect.Effect<void, never>;
  readonly protocolLogging?: {
    readonly logIncoming?: boolean;
    readonly logOutgoing?: boolean;
    readonly logger?: (event: EffectAcpProtocol.AcpProtocolLogEvent) => Effect.Effect<void, never>;
  };
  readonly onIncomingRequest?: EffectAcpClient.AcpClientOptions["onIncomingRequest"];
  readonly onTermination?: (error: EffectAcpErrors.AcpError) => Effect.Effect<void>;
  readonly onOutgoingResponseFailure?: EffectAcpClient.AcpClientOptions["onOutgoingResponseFailure"];
  readonly onOutgoingResponse?: EffectAcpClient.AcpClientOptions["onOutgoingResponse"];
  /**
   * Model ids the user configured for this instance. The model config option
   * accepts them even when the agent does not advertise them, and the agent
   * validates them instead.
   */
  readonly customModels?: ReadonlyArray<string>;
}

export interface AcpSessionRequestLogEvent {
  readonly method: string;
  readonly payload: unknown;
  readonly status: "started" | "succeeded" | "failed";
  readonly result?: unknown;
  readonly cause?: Cause.Cause<EffectAcpErrors.AcpError>;
}

export class AcpProcessGroupTerminationError extends Schema.TaggedError<AcpProcessGroupTerminationError>()(
  "AcpProcessGroupTerminationError",
  {
    detail: Schema.String,
    pid: Schema.optionalKey(Schema.Int),
    exitCode: Schema.optionalKey(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

const isAcpProcessGroupTerminationError = Schema.is(AcpProcessGroupTerminationError);

export interface AcpPosixProcessIdentity {
  readonly executable: string | undefined;
  readonly pgid: number;
  readonly pid: number;
  readonly ppid: number;
  readonly sid: number;
  /**
   * Linux `/proc/<pid>/stat` state when known (`R`/`S`/`D`/`Z`/…). Omitted on
   * platforms or fixtures that do not surface it. Zombies (`Z`) are already
   * dead and must not count as residual teardown survivors.
   */
  readonly state?: string;
  readonly startTime: string;
}

export interface AcpPosixProcessTreeController {
  readonly childPidsOf: (pid: number) => ReadonlyArray<number>;
  readonly childrenOf: (pid: number) => ReadonlyArray<AcpPosixProcessIdentity>;
  readonly identity: (pid: number) => AcpPosixProcessIdentity | undefined;
  readonly snapshot: () => ReadonlyArray<AcpPosixProcessIdentity>;
  readonly signalProcess: (pid: number, signal: NodeJS.Signals) => void;
}

export interface AcpLinuxCgroupLease {
  readonly contains: (pid: number) => boolean;
  readonly exists: () => boolean;
  readonly path: string;
  readonly relativePath: string;
  readonly kill: () => void;
  readonly populated: () => boolean;
  readonly remove: () => void;
}

export interface AcpLinuxCgroupController {
  readonly create: () => AcpLinuxCgroupLease | undefined;
}

export interface AcpPosixOwnershipRoot {
  captureAttempted?: boolean;
  value: AcpOwnedPosixProcess | undefined;
}

function decodeMountInfoPath(value: string): string {
  return value.replace(/\\([0-7]{3})/g, (_match, octal: string) =>
    String.fromCharCode(Number.parseInt(octal, 8)),
  );
}

export function parseUnifiedCgroupPath(contents: string): string | undefined {
  const matches = [...contents.matchAll(/^0::(\/.*)$/gm)];
  return matches.length === 1 ? matches[0]![1] : undefined;
}

export function isSafeCgroupPath(value: string): boolean {
  return (
    value.startsWith("/") &&
    !value.includes("(deleted)") &&
    NodePath.posix.normalize(value) === value
  );
}

export function parseCgroup2Mounts(
  contents: string,
): ReadonlyArray<{ readonly mountPoint: string; readonly root: string }> {
  const mounts: Array<{ readonly mountPoint: string; readonly root: string }> = [];
  for (const line of contents.split("\n")) {
    const [mount, filesystem] = line.split(" - ");
    if (mount === undefined || filesystem?.split(" ")[0] !== "cgroup2") continue;
    const fields = mount.split(" ");
    if (fields.length < 5) continue;
    mounts.push({
      mountPoint: decodeMountInfoPath(fields[4]!),
      root: decodeMountInfoPath(fields[3]!),
    });
  }
  return mounts;
}

export function parseCgroup2Mount(
  contents: string,
): { readonly mountPoint: string; readonly root: string } | undefined {
  return parseCgroup2Mounts(contents)[0];
}

export function wrapCommandForLinuxCgroup(
  lease: AcpLinuxCgroupLease,
  command: string,
  args: ReadonlyArray<string>,
): { readonly command: string; readonly args: ReadonlyArray<string> } {
  return {
    command: "/bin/sh",
    args: [
      "-c",
      [
        "lease_path=$1; expected=$2; shift 2",
        RAISE_OOM_SCORE_LINE,
        'printf "%s\\n" "$$" > "$lease_path/cgroup.procs" || exit 125',
        "actual=",
        "while IFS= read -r line; do",
        '  case "$line" in 0::*) [ -z "$actual" ] || exit 126; actual=${line#0::};; esac',
        "done < /proc/self/cgroup || exit 125",
        '[ "$actual" = "$expected" ] || exit 126',
        "unset ELECTRON_RUN_AS_NODE T3_ACP_CGROUP_WRAPPER",
        "trap 'exit 125' 0",
        // The trap alone does not cover a failed `exec`: bash — which is
        // /bin/sh on Arch derivatives — exits 127 without running the EXIT
        // trap, so a missing agent binary reported "killed by the wrapper"
        // instead of "never launched". The caller always hands us an absolute
        // target, so test it as an executable file rather than asking the
        // shell to resolve it. Name the target before exiting: exit 125 alone
        // does not say which path was rejected.
        '[ -f "$1" ] && [ -x "$1" ] || { printf "%s: %s: not an executable file\\n" "$0" "$1" >&2; exit 125; }',
        'exec "$@"',
      ].join("\n"),
      "t3-acp-cgroup-wrapper",
      lease.path,
      lease.relativePath,
      command,
      ...args,
    ],
  };
}

export function resolveLinuxCgroupTargetCommand(
  command: string,
  cwd: string,
  environment: NodeJS.ProcessEnv,
): string | undefined {
  // Match Node spawn PATH fallback when PATH is undefined. An explicitly empty
  // PATH stays empty (lookup only via empty-segment → cwd).
  const pathEnv = environment.PATH === undefined ? "/usr/bin:/bin" : environment.PATH;
  const candidates = command.includes(NodePath.sep)
    ? [NodePath.resolve(cwd, command)]
    : pathEnv
        .split(NodePath.delimiter)
        .map((entry) =>
          NodePath.join(
            entry.length === 0
              ? cwd
              : NodePath.isAbsolute(entry)
                ? entry
                : NodePath.resolve(cwd, entry),
            command,
          ),
        );
  for (const candidate of candidates) {
    try {
      if (!NodeFS.statSync(candidate).isFile()) continue;
      NodeFS.accessSync(candidate, NodeFS.constants.X_OK);
      return candidate;
    } catch {
      // Try the next PATH entry.
    }
  }
  return undefined;
}

const STALE_ACP_CGROUP_SIBLING = /^t3-acp-(\d+)-/;

export interface SweepStaleLinuxCgroupSiblingsOptions {
  readonly currentPid?: number;
  readonly isProcessAlive?: (pid: number) => boolean;
  readonly readPopulated?: (siblingPath: string) => "0" | "1" | undefined;
  readonly remove?: (siblingPath: string) => void;
}

function defaultCgroupOwnerIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException | undefined)?.code !== "ESRCH";
  }
}

function defaultReadCgroupPopulated(siblingPath: string): "0" | "1" | undefined {
  const state = /(?:^|\n)populated ([01])(?:\n|$)/.exec(
    NodeFS.readFileSync(NodePath.join(siblingPath, "cgroup.events"), "utf8"),
  )?.[1];
  return state === "0" || state === "1" ? state : undefined;
}

/** Best-effort removal of empty `t3-acp-<dead-pid>-*` sibling leases under a parent cgroup. */
export function sweepStaleLinuxCgroupSiblings(
  parentPath: string,
  options: SweepStaleLinuxCgroupSiblingsOptions = {},
): void {
  const currentPid = options.currentPid ?? process.pid;
  const isProcessAlive = options.isProcessAlive ?? defaultCgroupOwnerIsAlive;
  const readPopulated = options.readPopulated ?? defaultReadCgroupPopulated;
  const remove = options.remove ?? ((siblingPath: string) => NodeFS.rmdirSync(siblingPath));
  try {
    for (const entry of NodeFS.readdirSync(parentPath, { withFileTypes: true })) {
      try {
        if (!entry.isDirectory()) continue;
        const match = STALE_ACP_CGROUP_SIBLING.exec(entry.name);
        if (match === null) continue;
        const ownerPid = Number(match[1]);
        if (!Number.isSafeInteger(ownerPid) || ownerPid <= 1 || ownerPid === currentPid) continue;
        if (isProcessAlive(ownerPid)) continue;
        const siblingPath = NodePath.join(parentPath, entry.name);
        if (NodePath.dirname(siblingPath) !== parentPath) continue;
        if (readPopulated(siblingPath) !== "0") continue;
        remove(siblingPath);
      } catch {
        // Ignore unreadable or busy siblings; never fail lease creation.
      }
    }
  } catch {
    // Ignore readdir failures on the parent path.
  }
}

function tryCreateLinuxCgroupLease(
  currentRelative: string,
  mount: { readonly mountPoint: string; readonly root: string },
): AcpLinuxCgroupLease | undefined {
  if (
    !isSafeCgroupPath(mount.root) ||
    !isSafeCgroupPath(mount.mountPoint) ||
    !(
      mount.root === "/" ||
      currentRelative === mount.root ||
      currentRelative.startsWith(`${mount.root}/`)
    )
  ) {
    return undefined;
  }
  const mountRelative =
    mount.root === "/" ? currentRelative : currentRelative.slice(mount.root.length);
  const currentPath = NodePath.resolve(mount.mountPoint, `.${mountRelative}`);
  const resolvedMount = NodePath.resolve(mount.mountPoint);
  if (currentPath !== resolvedMount && !currentPath.startsWith(`${resolvedMount}${NodePath.sep}`)) {
    return undefined;
  }
  sweepStaleLinuxCgroupSiblings(currentPath);
  const childName = `t3-acp-${process.pid}-${NodeCrypto.randomUUID().replaceAll("-", "")}`;
  const childPath = NodePath.join(currentPath, childName);
  const childRelative = NodePath.posix.join(currentRelative, childName);
  if (NodePath.dirname(childPath) !== currentPath) return undefined;
  try {
    NodeFS.mkdirSync(childPath, { mode: 0o700 });
    NodeFS.accessSync(NodePath.join(childPath, "cgroup.procs"), NodeFS.constants.W_OK);
    NodeFS.accessSync(NodePath.join(childPath, "cgroup.kill"), NodeFS.constants.W_OK);
    NodeFS.accessSync(NodePath.join(childPath, "cgroup.events"), NodeFS.constants.R_OK);
    if (NodeFS.readFileSync(NodePath.join(childPath, "cgroup.type"), "utf8").trim() !== "domain") {
      throw new Error("ACP cgroup is not a domain cgroup");
    }
    if (typeof process.execve !== "function") throw new Error("process.execve is unavailable");
  } catch {
    try {
      NodeFS.rmdirSync(childPath);
    } catch {
      // The unavailable cgroup was never used for a child process.
    }
    return undefined;
  }
  return {
    contains: (pid) =>
      parseUnifiedCgroupPath(NodeFS.readFileSync(`/proc/${pid}/cgroup`, "utf8")) === childRelative,
    exists: () => NodeFS.existsSync(childPath),
    path: childPath,
    relativePath: childRelative,
    kill: () => NodeFS.writeFileSync(NodePath.join(childPath, "cgroup.kill"), "1\n"),
    populated: () => {
      const state = /(?:^|\n)populated ([01])(?:\n|$)/.exec(
        NodeFS.readFileSync(NodePath.join(childPath, "cgroup.events"), "utf8"),
      )?.[1];
      if (state === undefined) throw new Error("ACP cgroup.events has no populated state");
      return state === "1";
    },
    remove: () => {
      const directories = (path: string): ReadonlyArray<string> =>
        NodeFS.readdirSync(path, { withFileTypes: true }).flatMap((entry) =>
          entry.isDirectory()
            ? [...directories(NodePath.join(path, entry.name)), NodePath.join(path, entry.name)]
            : [],
        );
      for (const directory of directories(childPath)) NodeFS.rmdirSync(directory);
      NodeFS.rmdirSync(childPath);
    },
  };
}

export function makeLinuxCgroupController(): AcpLinuxCgroupController {
  return {
    create: () => {
      let currentRelative: string | undefined;
      let mounts: ReadonlyArray<{ readonly mountPoint: string; readonly root: string }> = [];
      try {
        currentRelative = parseUnifiedCgroupPath(NodeFS.readFileSync("/proc/self/cgroup", "utf8"));
        mounts = parseCgroup2Mounts(NodeFS.readFileSync("/proc/self/mountinfo", "utf8"));
      } catch {
        return undefined;
      }
      if (
        currentRelative === undefined ||
        !currentRelative.startsWith("/") ||
        mounts.length === 0
      ) {
        return undefined;
      }
      if (!isSafeCgroupPath(currentRelative)) return undefined;
      // Prefer the first mount that successfully creates a writable child cgroup.
      // Multi-mount hosts often list a read-only view before the delegated one.
      for (const mount of mounts) {
        const lease = tryCreateLinuxCgroupLease(currentRelative, mount);
        if (lease !== undefined) return lease;
      }
      return undefined;
    },
  };
}

// OS-state polls (cgroup emptiness, process trees) must use wall time. Under
// TestClock, Effect.sleep never resolves unless the test advances the clock.
const wallClock = Clock.Clock.defaultValue();
const withWallClock = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.provideService(effect, Clock.Clock, wallClock);

export function terminateLinuxCgroupLease(
  lease: AcpLinuxCgroupLease,
): Effect.Effect<void, AcpProcessGroupTerminationError> {
  const failure = (name: string, cause: unknown) =>
    new AcpProcessGroupTerminationError({
      cause,
      detail: `Failed to ${name} ACP cgroup ${lease.path}`,
    });
  return Effect.gen(function* () {
    let lastRemovalFailure: { readonly cause: unknown } | null = null;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (!lease.exists()) return;
      try {
        lease.kill();
      } catch (cause) {
        const code = (cause as NodeJS.ErrnoException | undefined)?.code;
        if (code !== "ENOENT") return yield* failure("kill", cause);
        if (!lease.exists()) return;
        yield* Effect.sleep("10 millis");
        continue;
      }
      let populated: boolean;
      try {
        populated = lease.populated();
      } catch (cause) {
        const code = (cause as NodeJS.ErrnoException | undefined)?.code;
        if (code === "ENOENT" && !lease.exists()) return;
        if (code === "ENOENT") {
          yield* Effect.sleep("10 millis");
          continue;
        }
        return yield* failure("read state for", cause);
      }
      if (populated) {
        lastRemovalFailure = null;
        yield* Effect.sleep("10 millis");
        continue;
      }
      try {
        lease.remove();
        lastRemovalFailure = null;
      } catch (cause) {
        const code = (cause as NodeJS.ErrnoException | undefined)?.code;
        if (code === "ENOENT" && !lease.exists()) return;
        if (code !== "EBUSY" && code !== "ENOTEMPTY" && code !== "ENOENT") {
          return yield* failure("remove", cause);
        }
        lastRemovalFailure = { cause };
      }
      if (!lease.exists()) return;
      yield* Effect.sleep("10 millis");
    }
    if (lastRemovalFailure !== null) {
      return yield* failure("remove", lastRemovalFailure.cause);
    }
    return yield* new AcpProcessGroupTerminationError({
      detail: `ACP cgroup ${lease.path} remained present after cgroup cleanup`,
    });
  }).pipe(withWallClock);
}

export function signalLinuxCgroupRootTerm(input: {
  readonly controller: AcpPosixProcessTreeController;
  readonly lease: AcpLinuxCgroupLease;
  readonly root: AcpPosixOwnershipRoot;
}): void {
  const root = input.root.value;
  if (root === undefined) return;
  try {
    const observed = input.controller.identity(root.pid);
    if (!samePosixProcessIdentity(root, observed) || !input.lease.contains(root.pid)) return;
    input.controller.signalProcess(root.pid, "SIGTERM");
  } catch {
    // TERM is optional. cgroup.kill remains the authoritative teardown.
  }
}

function readLinuxProcessIdentity(pid: number): AcpPosixProcessIdentity | undefined {
  try {
    const fields = linuxProcStatFields(NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8"));
    // After comm: state, ppid, pgrp, session, … starttime (field 22 / index 19).
    const state = fields[0];
    const ppid = Number(fields[1]);
    const pgid = Number(fields[2]);
    const sid = Number(fields[3]);
    const startTime = fields[19];
    if (
      state === undefined ||
      !Number.isSafeInteger(ppid) ||
      !Number.isSafeInteger(pgid) ||
      !Number.isSafeInteger(sid) ||
      startTime === undefined
    ) {
      return undefined;
    }
    let executable: string | undefined;
    try {
      executable = NodeFS.readlinkSync(`/proc/${pid}/exe`);
    } catch {
      executable = undefined;
    }
    return { executable, pgid, pid, ppid, sid, startTime, state };
  } catch {
    return undefined;
  }
}

/** Linux zombies keep pid/starttime until reaped; they are not live survivors. */
export function posixProcessIsZombie(process: AcpPosixProcessIdentity): boolean {
  return process.state === "Z";
}

function readLinuxChildPids(pid: number): ReadonlyArray<number> {
  const childPids = new Set<number>();
  let taskIds: ReadonlyArray<string> = [];
  try {
    taskIds = NodeFS.readdirSync(`/proc/${pid}/task`).filter((entry) =>
      /^[1-9][0-9]*$/.test(entry),
    );
  } catch {
    return [];
  }
  for (const taskId of taskIds) {
    try {
      for (const childPid of NodeFS.readFileSync(`/proc/${pid}/task/${taskId}/children`, "utf8")
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .map(Number)) {
        childPids.add(childPid);
      }
    } catch {
      // The task exited while its children were being read.
    }
  }
  return [...childPids];
}

function makeLinuxProcessTreeController(): AcpPosixProcessTreeController {
  return {
    childPidsOf: readLinuxChildPids,
    childrenOf: (pid) =>
      readLinuxChildPids(pid).flatMap((childPid) => {
        const identity = readLinuxProcessIdentity(childPid);
        return identity === undefined ? [] : [identity];
      }),
    identity: readLinuxProcessIdentity,
    snapshot: () =>
      NodeFS.readdirSync("/proc", { withFileTypes: true }).flatMap((entry) => {
        if (!entry.isDirectory() || !/^[1-9][0-9]*$/.test(entry.name)) return [];
        const identity = readLinuxProcessIdentity(Number(entry.name));
        return identity === undefined ? [] : [identity];
      }),
    signalProcess: (pid, signal) => process.kill(pid, signal),
  };
}

/** Read a bounded live subtree, validating the same PID/starttime identities as the ledger. */
function readLinuxOwnedSubtree(
  controller: AcpPosixProcessTreeController,
  root: AcpPosixProcessIdentity,
  lease: AcpLinuxCgroupLease | undefined,
): ReadonlyArray<AcpPosixProcessIdentity> {
  const pending = [root];
  const verified: AcpPosixProcessIdentity[] = [];
  for (let index = 0; index < pending.length; index += 1) {
    if (pending.length > 128) return [];
    const candidate = pending[index]!;
    try {
      const current = controller.identity(candidate.pid);
      if (current === undefined || !samePosixProcessIdentity(candidate, current)) continue;
      if (lease !== undefined && !lease.contains(current.pid)) continue;
      verified.push(current);
      pending.push(
        ...controller.childrenOf(current.pid).filter((child) => child.ppid === current.pid),
      );
    } catch {
      // A descendant can exit before its cgroup or children are read.
    }
  }
  return verified;
}

export function observePosixOwnershipLedger(input: {
  readonly childQueues: Map<number, Array<number>>;
  readonly controller: AcpPosixProcessTreeController;
  readonly frontier: Map<number, AcpOwnedPosixProcess>;
  readonly ledger: Map<string, AcpOwnedPosixProcess>;
  readonly maxProcesses?: number;
  readonly root: AcpPosixOwnershipRoot;
  readonly rootPid: number;
}): void {
  let rootIdentity: AcpPosixProcessIdentity | undefined = input.root.value;
  if (rootIdentity === undefined) {
    if (input.root.captureAttempted === true) {
      throw new AcpProcessGroupTerminationError({
        detail: `ACP process ${input.rootPid} exited before its ownership ledger was captured`,
      });
    }
    input.root.captureAttempted = true;
    rootIdentity = input.controller.identity(input.rootPid);
    if (rootIdentity === undefined) {
      throw new AcpProcessGroupTerminationError({
        detail: `ACP process ${input.rootPid} exited before its ownership ledger was captured`,
      });
    }
    const parent = input.controller.identity(rootIdentity.ppid);
    const ownedRoot = {
      ...rootIdentity,
      parentExecutable: parent?.executable,
      parentStartTime: parent?.startTime ?? "",
    };
    input.ledger.set(processIdentityKey(rootIdentity), ownedRoot);
    input.frontier.set(rootIdentity.pid, ownedRoot);
    input.root.value = ownedRoot;
  }
  const maxProcesses = Math.max(1, input.maxProcesses ?? Number.POSITIVE_INFINITY);
  let remainingBudget = maxProcesses;
  const pending = [...input.frontier.entries()];
  const visited = new Set<number>();
  while (pending.length > 0 && remainingBudget > 0) {
    const entry = pending.shift();
    if (entry === undefined) continue;
    const [parentPid, parent] = entry;
    input.frontier.delete(parentPid);
    if (visited.has(parent.pid)) continue;
    visited.add(parent.pid);
    remainingBudget -= 1;
    const observedParent = input.controller.identity(parent.pid);
    if (!samePosixProcessIdentity(parent, observedParent)) {
      input.childQueues.delete(parent.pid);
      continue;
    }
    const refreshedParent = { ...parent, ...observedParent };
    input.ledger.set(processIdentityKey(refreshedParent), refreshedParent);
    input.frontier.set(refreshedParent.pid, refreshedParent);
    let queuedChildren = input.childQueues.get(refreshedParent.pid);
    if (queuedChildren === undefined) {
      if (remainingBudget === 0) continue;
      remainingBudget -= 1;
      queuedChildren = [...input.controller.childPidsOf(refreshedParent.pid)];
    }
    while (queuedChildren.length > 0 && remainingBudget > 0) {
      const childPid = queuedChildren.shift();
      if (childPid === undefined) continue;
      remainingBudget -= 1;
      const child = input.controller.identity(childPid);
      if (child === undefined) continue;
      if (child.ppid !== parent.pid) continue;
      let reservedPid = input.frontier.get(child.pid);
      if (reservedPid !== undefined && !samePosixProcessIdentity(reservedPid, child)) {
        // PID reused under an owned parent; drop the stale reservation.
        input.frontier.delete(child.pid);
        for (const [key, owned] of input.ledger.entries()) {
          if (owned.pid === child.pid) input.ledger.delete(key);
        }
        reservedPid = undefined;
      }
      const childKey = processIdentityKey(child);
      const owned =
        reservedPid === undefined
          ? {
              ...child,
              parentExecutable: refreshedParent.executable,
              parentStartTime: refreshedParent.startTime,
            }
          : { ...reservedPid, ...child };
      input.ledger.set(childKey, owned);
      input.frontier.set(child.pid, owned);
    }
    if (queuedChildren.length === 0) input.childQueues.delete(refreshedParent.pid);
    else input.childQueues.set(refreshedParent.pid, queuedChildren);
  }
}

export function observePosixOwnershipLedgerContinuously(input: {
  readonly childQueues: Map<number, Array<number>>;
  readonly controller: AcpPosixProcessTreeController;
  readonly frontier: Map<number, AcpOwnedPosixProcess>;
  readonly ledger: Map<string, AcpOwnedPosixProcess>;
  readonly root: AcpPosixOwnershipRoot;
  readonly rootPid: number;
}): Effect.Effect<never> {
  return Effect.forever(
    Effect.gen(function* () {
      const startedAt = yield* Clock.currentTimeMillis;
      yield* Effect.sync(() => observePosixOwnershipLedger({ ...input, maxProcesses: 64 })).pipe(
        Effect.exit,
      );
      const targetInterval = input.frontier.size <= 32 ? 25 : input.frontier.size <= 128 ? 50 : 100;
      const completedAt = yield* Clock.currentTimeMillis;
      yield* Effect.sleep(`${Math.max(5, targetInterval - (completedAt - startedAt))} millis`);
    }),
  ).pipe(withWallClock);
}

export function makePosixProcessTreeController(
  platform: NodeJS.Platform,
): AcpPosixProcessTreeController {
  if (platform === "linux") return makeLinuxProcessTreeController();
  throw new AcpProcessGroupTerminationError({
    detail: `Detached ACP descendant ownership is unsupported on ${platform}`,
  });
}

function samePosixProcessIdentity(
  expected: AcpPosixProcessIdentity,
  observed: AcpPosixProcessIdentity | undefined,
): boolean {
  return (
    observed !== undefined &&
    observed.pid === expected.pid &&
    observed.startTime === expected.startTime
  );
}

export interface AcpOwnedPosixProcess extends AcpPosixProcessIdentity {
  readonly parentExecutable: string | undefined;
  readonly parentStartTime: string;
}

function processIdentityKey(process: AcpPosixProcessIdentity): string {
  return `${process.pid}:${process.startTime}`;
}

function processDepth(
  process: AcpPosixProcessIdentity,
  ledgerByPid: ReadonlyMap<number, AcpOwnedPosixProcess>,
): number {
  let depth = 0;
  let current = process;
  const seen = new Set<number>();
  while (!seen.has(current.pid)) {
    seen.add(current.pid);
    const parent = ledgerByPid.get(current.ppid);
    if (parent === undefined) break;
    depth += 1;
    current = parent;
  }
  return depth;
}

export function capturePosixOwnershipLedger(input: {
  readonly controller: AcpPosixProcessTreeController;
  readonly ledger: Map<string, AcpOwnedPosixProcess>;
  readonly root?: AcpPosixOwnershipRoot;
  readonly rootPid: number;
  readonly table?: ReadonlyArray<AcpPosixProcessIdentity>;
}): ReadonlyArray<AcpPosixProcessIdentity> {
  let table: ReadonlyArray<AcpPosixProcessIdentity>;
  if (input.table === undefined) {
    try {
      table = input.controller.snapshot();
    } catch (cause) {
      throw new AcpProcessGroupTerminationError({
        cause,
        detail: `Failed to snapshot ACP process tree ${input.rootPid}`,
      });
    }
  } else {
    table = input.table;
  }
  const byPid = new Map(table.map((process) => [process.pid, process]));
  let rootIdentity: AcpPosixProcessIdentity | undefined =
    input.root?.value ??
    [...input.ledger.values()].find((process) => process.pid === input.rootPid);
  if (rootIdentity === undefined) {
    rootIdentity = byPid.get(input.rootPid);
    if (rootIdentity === undefined) {
      throw new AcpProcessGroupTerminationError({
        detail: `ACP process ${input.rootPid} exited before its ownership ledger was captured`,
      });
    }
    const ownedRoot = {
      ...rootIdentity,
      parentExecutable: byPid.get(rootIdentity.ppid)?.executable,
      parentStartTime: byPid.get(rootIdentity.ppid)?.startTime ?? "",
    };
    input.ledger.set(processIdentityKey(rootIdentity), ownedRoot);
    if (input.root !== undefined) input.root.value = ownedRoot;
  }
  // Drop non-root ledger entries whose PID is free or whose identity no longer
  // matches the live process at that PID. Either case can block admission of a
  // legitimate child after PID reuse. Keep the root reservation even if the
  // root briefly disappears mid-teardown (finalizer retry still needs it).
  for (const [key, owned] of input.ledger.entries()) {
    if (owned.pid === input.rootPid) continue;
    const live = byPid.get(owned.pid);
    if (live === undefined || !samePosixProcessIdentity(owned, live)) {
      input.ledger.delete(key);
    }
  }
  const children = new Map<number, Array<AcpPosixProcessIdentity>>();
  const retainedByPid = new Map(
    [...input.ledger.values()]
      .filter((owned) => samePosixProcessIdentity(owned, byPid.get(owned.pid)))
      .map((owned) => [owned.pid, owned]),
  );
  for (const process of table) {
    const siblings = children.get(process.ppid) ?? [];
    siblings.push(process);
    children.set(process.ppid, siblings);
  }
  const pending = [...input.ledger.values()].filter((owned) =>
    samePosixProcessIdentity(owned, byPid.get(owned.pid)),
  );
  const visited = new Set<number>();
  while (pending.length > 0) {
    const parent = pending.shift();
    if (parent === undefined || visited.has(parent.pid)) continue;
    visited.add(parent.pid);
    const observedParent = byPid.get(parent.pid);
    if (!samePosixProcessIdentity(parent, observedParent)) continue;
    const refreshedParent = { ...parent, ...observedParent };
    input.ledger.set(processIdentityKey(parent), refreshedParent);
    for (const process of children.get(refreshedParent.pid) ?? []) {
      const reservedPid = retainedByPid.get(process.pid);
      if (reservedPid !== undefined && !samePosixProcessIdentity(reservedPid, process)) continue;
      const owned =
        reservedPid === undefined
          ? {
              ...process,
              parentExecutable: refreshedParent.executable,
              parentStartTime: refreshedParent.startTime,
            }
          : { ...reservedPid, ...process };
      input.ledger.set(processIdentityKey(process), owned);
      retainedByPid.set(process.pid, owned);
      pending.push(owned);
    }
  }
  return table;
}

export function terminatePosixOwnedProcessTree(input: {
  readonly controller: AcpPosixProcessTreeController;
  readonly discoveryPasses?: number;
  readonly grace?: Duration.Input;
  readonly ledger?: Map<string, AcpOwnedPosixProcess>;
  readonly root?: AcpPosixOwnershipRoot;
  readonly rootPid: number;
}): Effect.Effect<void, AcpProcessGroupTerminationError> {
  // This portable fallback can only admit processes whose exact parent chain is
  // visible before it breaks. A descendant that double-forks before discovery
  // requires pre-exec cgroup containment for a hard ownership guarantee.
  const ledger = input.ledger ?? new Map<string, AcpOwnedPosixProcess>();

  const fail = (detail: string, cause?: unknown) =>
    new AcpProcessGroupTerminationError({ detail, ...(cause === undefined ? {} : { cause }) });
  const snapshot = () => {
    try {
      return input.controller.snapshot();
    } catch (cause) {
      throw fail(`Failed to snapshot ACP process tree ${input.rootPid}`, cause);
    }
  };
  const discover = (table: ReadonlyArray<AcpPosixProcessIdentity>) =>
    capturePosixOwnershipLedger({
      controller: input.controller,
      ledger,
      ...(input.root === undefined ? {} : { root: input.root }),
      rootPid: input.rootPid,
      table,
    });
  const signalPhase = (signal: NodeJS.Signals, includeRoot: boolean) => {
    const table = snapshot();
    discover(table);
    const byPid = new Map(table.map((entry) => [entry.pid, entry]));
    const current = input.controller.identity(process.pid);
    if (current === undefined) throw fail("Cannot identify the current SSHCode process group");
    const ledgerByPid = new Map(
      [...ledger.values()].map((process) => [process.pid, process] as const),
    );
    const pending = [...ledger.values()].filter(
      (candidate) =>
        (includeRoot || candidate.pid !== input.rootPid) &&
        samePosixProcessIdentity(candidate, byPid.get(candidate.pid)),
    );
    const retainedByPid = new Map(
      [...ledger.values()]
        .filter((owned) => samePosixProcessIdentity(owned, byPid.get(owned.pid)))
        .map((owned) => [owned.pid, owned]),
    );
    const signalled = new Set<number>();
    while (pending.length > 0) {
      pending.sort(
        (left, right) => processDepth(right, ledgerByPid) - processDepth(left, ledgerByPid),
      );
      const candidate = pending.shift();
      if (candidate === undefined || signalled.has(candidate.pid)) continue;
      const observed = input.controller.identity(candidate.pid);
      if (
        candidate.pid <= 1 ||
        candidate.pid === process.pid ||
        observed === undefined ||
        observed.pgid === current.pgid ||
        observed.sid === current.sid ||
        !samePosixProcessIdentity(candidate, observed)
      ) {
        continue;
      }
      for (const child of input.controller.childrenOf(candidate.pid)) {
        if (child.ppid !== candidate.pid) continue;
        const reservedPid = retainedByPid.get(child.pid);
        if (reservedPid !== undefined && !samePosixProcessIdentity(reservedPid, child)) continue;
        const owned =
          reservedPid === undefined
            ? {
                ...child,
                parentExecutable: observed.executable,
                parentStartTime: observed.startTime,
              }
            : { ...reservedPid, ...child };
        ledger.set(processIdentityKey(child), owned);
        ledgerByPid.set(child.pid, owned);
        retainedByPid.set(child.pid, owned);
        // Signal newly discovered children in this same pass (fork-during-kill).
        if (
          (includeRoot || child.pid !== input.rootPid) &&
          !signalled.has(child.pid) &&
          samePosixProcessIdentity(owned, input.controller.identity(child.pid))
        ) {
          pending.push(owned);
        }
      }
      try {
        // Linux starttime prevents PID reuse across observations, but Node does
        // not expose pidfd_send_signal. A final read-to-kill race remains.
        input.controller.signalProcess(candidate.pid, signal);
        signalled.add(candidate.pid);
      } catch (cause) {
        if (samePosixProcessIdentity(candidate, input.controller.identity(candidate.pid))) {
          throw fail(`Failed to signal ACP process ${candidate.pid}`, cause);
        }
      }
    }
  };

  return Effect.gen(function* () {
    const passes = Math.max(2, Math.min(input.discoveryPasses ?? 4, 8));
    for (let pass = 0; pass < passes; pass += 1) {
      yield* Effect.try({
        try: () => signalPhase("SIGTERM", false),
        catch: (cause) => cause as AcpProcessGroupTerminationError,
      });
      yield* Effect.sleep("10 millis");
    }
    yield* Effect.try({
      try: () => signalPhase("SIGTERM", true),
      catch: (cause) => cause as AcpProcessGroupTerminationError,
    });
    const grace = input.grace ?? "1 second";
    if (grace !== 0) yield* Effect.sleep(grace);
    for (let pass = 0; pass < passes; pass += 1) {
      yield* Effect.try({
        try: () => signalPhase("SIGKILL", true),
        catch: (cause) => cause as AcpProcessGroupTerminationError,
      });
      yield* Effect.sleep("10 millis");
    }
    const finalTable = snapshot();
    discover(finalTable);
    const survivors = new Map(finalTable.map((entry) => [entry.pid, entry]));
    const residual = [...ledger.values()].filter((owned) => {
      const observed = survivors.get(owned.pid);
      if (!samePosixProcessIdentity(owned, observed) || observed === undefined) {
        return false;
      }
      // Already-killed zombies still appear in /proc until reaped; not live.
      return !posixProcessIsZombie(observed);
    });
    if (residual.length > 0) {
      return yield* fail(
        `ACP process tree ${input.rootPid} retained owned processes: ${residual.map((entry) => entry.pid).join(", ")}`,
      );
    }
  }).pipe(withWallClock);
}

export function windowsTaskkillResultIsSuccess(exitCode: number, _output?: string): boolean {
  return exitCode === 0;
}

export const terminateWindowsProcessTreeWithTaskkill = (
  pid: number,
): Effect.Effect<void, AcpProcessGroupTerminationError, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const taskkill = yield* spawner.spawn(
        ChildProcess.make("taskkill", ["/PID", String(pid), "/T", "/F"]),
      );
      const outputFiber = yield* Stream.decodeText(taskkill.all).pipe(
        Stream.mkString,
        Effect.forkScoped,
      );
      const exitCode = Number(yield* taskkill.exitCode);
      const output = yield* Fiber.join(outputFiber);
      // A missing leader cannot prove that inherited descendants exited.
      if (windowsTaskkillResultIsSuccess(exitCode, output)) return;
      const trimmedOutput = output.trim();
      return yield* new AcpProcessGroupTerminationError({
        detail: `taskkill exited ${exitCode} for ACP process tree ${pid}`,
        pid,
        exitCode,
        ...(trimmedOutput.length === 0
          ? {}
          : { cause: trimmedOutput.length > 500 ? trimmedOutput.slice(0, 500) : trimmedOutput }),
      });
    }),
  ).pipe(
    Effect.mapError((cause) =>
      isAcpProcessGroupTerminationError(cause)
        ? cause
        : new AcpProcessGroupTerminationError({
            cause,
            detail: `Failed to run taskkill for ACP process tree ${pid}`,
            pid,
          }),
    ),
  );

export function selectAcpAgentAuthMethod(
  authMethods: ReadonlyArray<EffectAcpSchema.AuthMethod> | undefined,
  preferredMethodId?: string,
): EffectAcpSchema.AuthMethod | undefined {
  const preferred = preferredMethodId?.trim();
  if (preferred) {
    return authMethods?.find((method) => method.id === preferred);
  }
  return authMethods?.find((method) => method.type === undefined || method.type === "agent");
}

function isAcpAuthenticationRequired(error: EffectAcpErrors.AcpError): boolean {
  return error._tag === "AcpRequestError" && error.code === -32000;
}

export interface AcpSessionRuntimeStartResult {
  readonly sessionId: string;
  readonly initializeResult: EffectAcpSchema.InitializeResponse;
  readonly sessionSetupResult:
    | EffectAcpSchema.ForkSessionResponse
    | EffectAcpSchema.LoadSessionResponse
    | EffectAcpSchema.NewSessionResponse
    | EffectAcpSchema.ResumeSessionResponse;
  readonly modelConfigId: string | undefined;
}

export interface AcpSessionActivationOptions {
  readonly mcpServers?: ReadonlyArray<EffectAcpSchema.McpServer>;
  readonly acpMcpServers?: ReadonlyArray<EffectAcpSchema.McpServer>;
}

export class AcpSessionRuntime extends Context.Service<
  AcpSessionRuntime,
  {
    /**
     * Registers a handler for `session/request_permission`.
     * @see https://agentclientprotocol.com/protocol/schema#session/request_permission
     */
    readonly handleRequestPermission: EffectAcpClient.AcpClient["Service"]["handleRequestPermission"];
    /**
     * Registers a handler for `session/elicitation`.
     * @see https://agentclientprotocol.com/protocol/schema#session/elicitation
     */
    readonly handleElicitation: EffectAcpClient.AcpClient["Service"]["handleElicitation"];
    readonly handleMcpConnect: EffectAcpClient.AcpClient["Service"]["handleMcpConnect"];
    readonly handleMcpMessage: EffectAcpClient.AcpClient["Service"]["handleMcpMessage"];
    readonly handleMcpDisconnect: EffectAcpClient.AcpClient["Service"]["handleMcpDisconnect"];
    readonly handleMcpNotification: EffectAcpClient.AcpClient["Service"]["handleMcpNotification"];
    /**
     * Registers a handler for `fs/read_text_file`.
     * @see https://agentclientprotocol.com/protocol/schema#fs/read_text_file
     */
    readonly handleReadTextFile: EffectAcpClient.AcpClient["Service"]["handleReadTextFile"];
    /**
     * Registers a handler for `fs/write_text_file`.
     * @see https://agentclientprotocol.com/protocol/schema#fs/write_text_file
     */
    readonly handleWriteTextFile: EffectAcpClient.AcpClient["Service"]["handleWriteTextFile"];
    /**
     * Registers a handler for `terminal/create`.
     * @see https://agentclientprotocol.com/protocol/schema#terminal/create
     */
    readonly handleCreateTerminal: EffectAcpClient.AcpClient["Service"]["handleCreateTerminal"];
    /**
     * Registers a handler for `terminal/output`.
     * @see https://agentclientprotocol.com/protocol/schema#terminal/output
     */
    readonly handleTerminalOutput: EffectAcpClient.AcpClient["Service"]["handleTerminalOutput"];
    /**
     * Registers a handler for `terminal/wait_for_exit`.
     * @see https://agentclientprotocol.com/protocol/schema#terminal/wait_for_exit
     */
    readonly handleTerminalWaitForExit: EffectAcpClient.AcpClient["Service"]["handleTerminalWaitForExit"];
    /**
     * Registers a handler for `terminal/kill`.
     * @see https://agentclientprotocol.com/protocol/schema#terminal/kill
     */
    readonly handleTerminalKill: EffectAcpClient.AcpClient["Service"]["handleTerminalKill"];
    /**
     * Registers a handler for `terminal/release`.
     * @see https://agentclientprotocol.com/protocol/schema#terminal/release
     */
    readonly handleTerminalRelease: EffectAcpClient.AcpClient["Service"]["handleTerminalRelease"];
    /**
     * Registers a handler for `session/update`.
     * @see https://agentclientprotocol.com/protocol/schema#session/update
     */
    readonly handleSessionUpdate: EffectAcpClient.AcpClient["Service"]["handleSessionUpdate"];
    /** During start() only the runtime knows whether it negotiated load or resume. */
    readonly isLoadingSession?: (sessionId: string) => boolean;
    /**
     * Registers a handler for `session/elicitation/complete`.
     * @see https://agentclientprotocol.com/protocol/schema#session/elicitation/complete
     */
    readonly handleElicitationComplete: EffectAcpClient.AcpClient["Service"]["handleElicitationComplete"];
    /**
     * Registers a fallback extension request handler.
     * @see https://agentclientprotocol.com/protocol/extensibility
     */
    readonly handleUnknownExtRequest: EffectAcpClient.AcpClient["Service"]["handleUnknownExtRequest"];
    /**
     * Registers a fallback extension notification handler.
     * @see https://agentclientprotocol.com/protocol/extensibility
     */
    readonly handleUnknownExtNotification: EffectAcpClient.AcpClient["Service"]["handleUnknownExtNotification"];
    /**
     * Registers a typed extension request handler.
     * @see https://agentclientprotocol.com/protocol/extensibility
     */
    readonly handleExtRequest: EffectAcpClient.AcpClient["Service"]["handleExtRequest"];
    /**
     * Registers a typed extension notification handler.
     * @see https://agentclientprotocol.com/protocol/extensibility
     */
    readonly handleExtNotification: EffectAcpClient.AcpClient["Service"]["handleExtNotification"];
    /**
     * Sends only `initialize` and returns the agent's response. Health probes use this to read
     * advertised capabilities without authenticating or opening a session, so a probe can never
     * start an interactive login or boot MCP servers.
     * @see https://agentclientprotocol.com/protocol/schema#initialize
     */
    readonly initialize: () => Effect.Effect<
      EffectAcpSchema.InitializeResponse,
      EffectAcpErrors.AcpError
    >;
    /** Explicit login uses the negotiated v1 authenticate / v2 auth/login operation. */
    readonly authenticate?: (methodId: string) => Effect.Effect<void, EffectAcpErrors.AcpError>;
    /**
     * Initializes the ACP connection, authenticates, and loads, resumes, or creates the session.
     * Concurrent calls share the same in-flight startup and a failed startup may be retried.
     */
    readonly start: () => Effect.Effect<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError>;
    /** Stream of parsed root-session events and connection failures. */
    readonly getEvents: () => Stream.Stream<AcpSessionRuntimeEvent, never>;
    /**
     * For a consumer of `getEvents` that only answers barriers: updates are then no longer parsed,
     * tracked and queued for it. Mode and configuration state stays current.
     */
    readonly skipEvents?: Effect.Effect<void>;
    /** Waits for queued events to be processed, or for the runtime scope to close. */
    readonly drainEvents: Effect.Effect<void>;
    /** Latest mode state observed from session setup and `session/update` notifications. */
    readonly getModeState: Effect.Effect<AcpSessionModeState | undefined>;
    /** Latest configuration options observed from session setup and configuration writes. */
    readonly getConfigOptions: Effect.Effect<ReadonlyArray<EffectAcpSchema.SessionConfigOption>>;
    readonly createSession: (
      options?: AcpSessionActivationOptions,
    ) => Effect.Effect<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError>;
    readonly loadSession: (
      sessionId: string,
      options?: AcpSessionActivationOptions,
    ) => Effect.Effect<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError>;
    readonly resumeSession: (
      sessionId: string,
      options?: AcpSessionActivationOptions,
    ) => Effect.Effect<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError>;
    readonly forkSession: (
      sessionId: string,
      options?: AcpSessionActivationOptions,
    ) => Effect.Effect<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError>;
    readonly listSessions: (
      cursor?: string,
    ) => Effect.Effect<EffectAcpSchema.ListSessionsResponse, EffectAcpErrors.AcpError>;
    readonly closeSession: (
      sessionId?: string,
    ) => Effect.Effect<EffectAcpSchema.CloseSessionResponse, EffectAcpErrors.AcpError>;
    readonly deleteSession: (
      sessionId: string,
    ) => Effect.Effect<EffectAcpSchema.DeleteSessionResponse, EffectAcpErrors.AcpError>;
    readonly listProviders: Effect.Effect<
      EffectAcpSchema.ListProvidersResponse,
      EffectAcpErrors.AcpError
    >;
    readonly setProvider: (
      provider: EffectAcpSchema.SetProviderRequest,
    ) => Effect.Effect<EffectAcpSchema.SetProviderResponse, EffectAcpErrors.AcpError>;
    readonly disableProvider: (
      providerId: string,
    ) => Effect.Effect<EffectAcpSchema.DisableProviderResponse, EffectAcpErrors.AcpError>;
    /** Logs out the current ACP identity when the agent advertises support. */
    readonly logout: Effect.Effect<EffectAcpSchema.LogoutResponse, EffectAcpErrors.AcpError>;
    /**
     * Sends a prompt turn to the active session. `options.dispatched` settles once the
     * `session/prompt` RPC is registered as the active prompt, so a caller that forks this
     * effect knows when a later `cancel` will target this prompt. `options.released` lets the
     * next prompt go out while this one's response is still held; it still resolves this call.
     * @see https://agentclientprotocol.com/protocol/schema#session/prompt
     */
    readonly prompt: (
      payload: Omit<EffectAcpSchema.PromptRequest, "sessionId">,
      options?: {
        readonly dispatched?: Deferred.Deferred<void>;
        readonly released?: Deferred.Deferred<void>;
        readonly isSteer?: boolean;
      },
    ) => Effect.Effect<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>;
    /**
     * Sends a real ACP `session/cancel` notification for the active session.
     * @see https://agentclientprotocol.com/protocol/schema#session/cancel
     */
    readonly cancel: Effect.Effect<void, EffectAcpErrors.AcpError>;
    /** Extension workers end with this process, including on unexpected transport loss. */
    readonly forkInRuntime: (work: Effect.Effect<void>) => Effect.Effect<void>;
    readonly isPromptActive: Effect.Effect<boolean>;
    /** A transport that queues requests asynchronously can register a prompt before sending it. */
    readonly awaitPromptQueued?: Effect.Effect<void>;
    /** A short prompt can start and end between two background checks. */
    readonly promptGeneration?: () => number;
    readonly scopeUnit?: string | undefined;
    readonly processContainment:
      | "cgroup-v2"
      | "process-ledger-reduced-guarantee"
      | "process-group"
      | "none";
    readonly commandStdin?: LinuxCommandStdin;
    /** Terminates the opt-in detached ACP process group and all inherited work. */
    readonly terminateProcessGroup?: Effect.Effect<void, AcpProcessGroupTerminationError>;
    /**
     * Selects the active mode through the negotiated `mode` configuration option.
     * This is a no-op when the requested mode is already active.
     * @see https://agentclientprotocol.com/protocol/schema#session/set_config_option
     */
    readonly setMode: (
      modeId: string,
    ) => Effect.Effect<EffectAcpSchema.SetSessionModeResponse, EffectAcpErrors.AcpError>;
    /**
     * Updates a session configuration option and the runtime configuration snapshot.
     * @see https://agentclientprotocol.com/protocol/schema#session/set_config_option
     */
    readonly setSessionModel: (
      modelId: string,
      meta?: EffectAcpSchema.SetSessionModelRequest["_meta"],
    ) => Effect.Effect<EffectAcpSchema.SetSessionModelResponse, EffectAcpErrors.AcpError>;
    readonly setConfigOption: (
      configId: string,
      value: string | boolean,
      options?: { readonly allowUnlistedValue?: boolean; readonly force?: boolean },
    ) => Effect.Effect<EffectAcpSchema.SetSessionConfigOptionResponse, EffectAcpErrors.AcpError>;
    /**
     * Selects the base model through the negotiated model configuration option.
     * @see https://agentclientprotocol.com/protocol/schema#session/set_config_option
     */
    readonly setModel: (model: string) => Effect.Effect<void, EffectAcpErrors.AcpError>;
    /**

     * Sends a generic ACP extension request and records it through the request logger.
     * @see https://agentclientprotocol.com/protocol/extensibility
     */
    readonly request: (
      method: string,
      payload: unknown,
    ) => Effect.Effect<unknown, EffectAcpErrors.AcpError>;
    /**
     * Sends a generic ACP extension notification.
     * @see https://agentclientprotocol.com/protocol/extensibility
     */
    readonly notify: (
      method: string,
      payload: unknown,
    ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  }
>()("@t3tools/provider-acp/server/AcpSessionRuntime") {}

interface AcpStartedState extends AcpSessionRuntimeStartResult {}

type AcpStartState =
  | { readonly _tag: "NotStarted" }
  | {
      readonly _tag: "Starting";
      readonly deferred: Deferred.Deferred<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError>;
    }
  | { readonly _tag: "Started"; readonly result: AcpStartedState };

type AcpInitializeState =
  | { readonly _tag: "NotStarted" }
  | {
      readonly _tag: "Starting";
      readonly deferred: Deferred.Deferred<
        EffectAcpSchema.InitializeResponse,
        EffectAcpErrors.AcpError
      >;
    }
  | { readonly _tag: "Started"; readonly result: EffectAcpSchema.InitializeResponse };

interface AcpAssistantSegmentState {
  readonly nextSegmentIndex: number;
  readonly activeItemId?: string;
}

interface EnsureActiveAssistantSegmentResult {
  readonly itemId: string;
  readonly startedEvent?: Extract<AcpParsedSessionEvent, { readonly _tag: "AssistantItemStarted" }>;
}

interface AcpActivePrompt {
  readonly fiber: Fiber.Fiber<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>;
  readonly completed: Deferred.Deferred<void>;
  /** Settles once the prompt is queued to the agent, or its call has ended without that. */
  readonly queued: Deferred.Deferred<void>;
}

// A fiber stopped before its call began never settles queued, so its end counts too.
const awaitPromptQueued = (prompt: AcpActivePrompt) =>
  Effect.raceFirst(Deferred.await(prompt.queued), Fiber.await(prompt.fiber).pipe(Effect.asVoid));

export const make = (
  options: AcpSessionRuntimeOptions,
): Effect.Effect<
  AcpSessionRuntime["Service"],
  EffectAcpErrors.AcpError,
  ChildProcessSpawner.ChildProcessSpawner | Crypto.Crypto | Scope.Scope
> =>
  Effect.gen(function* () {
    const crypto = yield* Crypto.Crypto;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    // A child of the caller's scope, so termination can close the runtime without closing the caller's.
    const runtimeScope = yield* Scope.fork(yield* Scope.Scope);
    const eventQueue = yield* Queue.unbounded<AcpSessionRuntimeEvent>();
    const modeStateRef = yield* Ref.make<AcpSessionModeState | undefined>(undefined);
    const toolCallsRef = yield* Ref.make(new Map<string, AcpToolCallTrackedState>());
    // Recently shown tool calls. A late update to a finished call is not a new
    // boundary in the answer, although its progress state is gone.
    const shownToolCallIds = new Set<string>();
    const assistantItemRuntimeId = yield* crypto.randomUUIDv4().pipe(
      Effect.mapError(
        (cause) =>
          new EffectAcpErrors.AcpTransportError({
            detail: "Failed to generate an ACP assistant item runtime identifier.",
            cause,
          }),
      ),
    );
    const assistantSegmentRef = yield* Ref.make<AcpAssistantSegmentState>({ nextSegmentIndex: 0 });
    const configOptionsRef = yield* Ref.make(sessionConfigOptionsFromSetup(undefined));
    const initializeStateRef = yield* Ref.make<AcpInitializeState>({ _tag: "NotStarted" });
    const startStateRef = yield* Ref.make<AcpStartState>({ _tag: "NotStarted" });
    const startupMetadataRef = yield* Ref.make<
      ReadonlyArray<{
        readonly notification: EffectAcpSchema.SessionNotification;
        readonly wireSequence: number;
      }>
    >([]);
    const notificationSemaphore = yield* Semaphore.make(1);
    const terminationErrorRef = yield* Ref.make<Option.Option<EffectAcpErrors.AcpError>>(
      Option.none(),
    );
    const stoppingRef = yield* Ref.make(false);
    const stderrFailure = yield* Deferred.make<never, EffectAcpErrors.AcpError>();
    const stderrTailRef = yield* Ref.make("");
    const homeDirectory = yield* HostProcess.HomeDirectory;
    const stderrDrained = yield* Deferred.make<void>();
    const runtimeClosed = yield* Deferred.make<void>();
    const promptSerializationSemaphore = yield* Semaphore.make(1);
    const joinPrompt = (
      fiber: Fiber.Fiber<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>,
    ) =>
      Fiber.join(fiber).pipe(
        Effect.catchCause((cause) =>
          options.cancelBehavior !== "wait-for-prompt" && Cause.hasInterruptsOnly(cause)
            ? Effect.succeed({ stopReason: "cancelled" } satisfies EffectAcpSchema.PromptResponse)
            : Effect.failCause(cause),
        ),
      );
    const sessionLoadSemaphore = yield* Semaphore.make(1);
    const promptDispatchSemaphore = yield* Semaphore.make(1);
    const activePromptRef = yield* Ref.make<Option.Option<AcpActivePrompt>>(Option.none());
    let promptGeneration = 0;
    const assistantUpdatesOpenRef = yield* Ref.make(true);
    const sessionLoadGateRef = yield* Ref.make<Option.Option<SessionLoadGate>>(Option.none());

    const ensureConnected = Effect.gen(function* () {
      const error = yield* Ref.get(terminationErrorRef);
      if (Option.isSome(error)) {
        return yield* error.value;
      }
      if (yield* Ref.get(stoppingRef)) {
        return yield* new EffectAcpErrors.AcpTransportError({
          detail: "The ACP session runtime is closed.",
          cause: undefined,
        });
      }
    });

    const enrichProcessExitWithStderr = (
      error: EffectAcpErrors.AcpError,
    ): Effect.Effect<EffectAcpErrors.AcpError> =>
      error._tag !== "AcpProcessExitedError" || (error.stderr?.trim().length ?? 0) > 0
        ? Effect.succeed(error)
        : Deferred.await(stderrDrained).pipe(
            Effect.timeout("250 millis"),
            Effect.ignore,
            Effect.andThen(Ref.get(stderrTailRef)),
            Effect.map((tail) => {
              const stderr = sanitizeAcpStderrExcerpt(tail, homeDirectory);
              return stderr.length === 0
                ? error
                : new EffectAcpErrors.AcpProcessExitedError({
                    ...(error.code !== undefined ? { code: error.code } : {}),
                    ...(error.signal !== undefined ? { signal: error.signal } : {}),
                    ...(error.pid !== undefined ? { pid: error.pid } : {}),
                    stderr,
                    ...(error.cause !== undefined ? { cause: error.cause } : {}),
                  });
            }),
          );

    const recordTermination = Effect.fn("AcpSessionRuntime.recordTermination")(function* (
      error: EffectAcpErrors.AcpError,
    ) {
      if (yield* Ref.get(stoppingRef)) {
        return;
      }
      const enriched = yield* enrichProcessExitWithStderr(error);
      const firstTermination = yield* Ref.modify(terminationErrorRef, (current) =>
        Option.isSome(current)
          ? ([false, current] as const)
          : ([true, Option.some(enriched)] as const),
      );
      if (!firstTermination) {
        return;
      }
      yield* closeActiveAssistantSegment({ queue: eventQueue, assistantSegmentRef });
      yield* Queue.offer(eventQueue, { _tag: "ConnectionTerminated", error: enriched });
    });

    const logRequest = (event: AcpSessionRequestLogEvent) =>
      options.requestLogger ? options.requestLogger(event) : Effect.void;

    const runLoggedRequest = <A>(
      method: string,
      payload: unknown,
      effect: Effect.Effect<A, EffectAcpErrors.AcpError>,
    ): Effect.Effect<A, EffectAcpErrors.AcpError> => {
      // Session load has its own replay deadline. Interactive auth may wait on the user.
      const request =
        method === "initialize" || method === "session/new" || method === "session/resume"
          ? effect.pipe(
              Effect.timeoutOrElse({
                duration: startupRequestTimeout,
                orElse: () =>
                  Effect.fail(
                    new EffectAcpErrors.AcpTransportError({
                      operation: "call-rpc",
                      method,
                      detail: `${method} timed out waiting for RPC response`,
                      cause: undefined,
                    }),
                  ),
              }),
              // Closing a dead client can interrupt its handshake before the RPC failure arrives.
              Effect.catchCauseIf(Cause.hasInterruptsOnly, (cause) =>
                Ref.get(terminationErrorRef).pipe(
                  Effect.flatMap(
                    Option.match({ onNone: () => Effect.failCause(cause), onSome: Effect.fail }),
                  ),
                ),
              ),
            )
          : effect;
      return logRequest({ method, payload, status: "started" }).pipe(
        Effect.flatMap(() =>
          (options.onStderr
            ? Effect.raceFirst(request, Deferred.await(stderrFailure))
            : request
          ).pipe(
            Effect.catch((error) =>
              enrichProcessExitWithStderr(error).pipe(Effect.flatMap(Effect.fail)),
            ),
            Effect.tap((result) =>
              logRequest({
                method,
                payload,
                status: "succeeded",
                result,
              }),
            ),
            Effect.onError((cause) =>
              logRequest({
                method,
                payload,
                status: "failed",
                cause,
              }),
            ),
          ),
        ),
      );
    };

    const spawnCommand =
      options.spawn.shell === false
        ? { command: options.spawn.command, args: options.spawn.args, shell: false }
        : yield* resolveSpawnCommand(options.spawn.command, options.spawn.args, {
            ...(options.spawn.env ? { env: options.spawn.env } : {}),
            extendEnv: options.spawn.extendEnv ?? true,
          });
    const agentScope = yield* AgentScope;
    // A private lease lives under the server process, outside its agents'
    // memory budget. Prefer the managed scope when the server shares memory.
    const linuxCgroupLease =
      options.ownDescendantProcessGroups === true &&
      options.processGroupPlatform === "linux" &&
      (spawnCommand.shell ||
        !agentScope.sharesAgentMemory ||
        !(yield* agentScope.sharesAgentMemory))
        ? yield* Effect.sync(() => {
            try {
              if (options.linuxCgroupController === null) return undefined;
              return (options.linuxCgroupController ?? makeLinuxCgroupController()).create();
            } catch {
              return undefined;
            }
          })
        : undefined;
    // This is lifecycle containment for inherited provider work. It is not a
    // security boundary against a provider that can modify its delegated cgroup.
    if (linuxCgroupLease !== undefined) {
      yield* Scope.addFinalizer(
        runtimeScope,
        Effect.uninterruptible(terminateLinuxCgroupLease(linuxCgroupLease)).pipe(
          Effect.ignoreCause({ log: true }),
        ),
      );
    }
    const containedTargetCommand =
      linuxCgroupLease === undefined || NodePath.isAbsolute(spawnCommand.command)
        ? spawnCommand.command
        : yield* Effect.gen(function* () {
            const resolved = resolveLinuxCgroupTargetCommand(
              spawnCommand.command,
              options.spawn.cwd ?? options.cwd,
              { ...(options.spawn.extendEnv === false ? {} : process.env), ...options.spawn.env },
            );
            if (resolved !== undefined) return resolved;
            return yield* new EffectAcpErrors.AcpSpawnError({
              command: options.spawn.command,
              cause: new Error("Contained ACP command was not found on PATH"),
            });
          });
    // A cgroup lease is already its own leaf cgroup, so it only needs the
    // raised OOM score (in its wrapper). Other agents get their own scope.
    const scopedLaunch =
      linuxCgroupLease !== undefined || spawnCommand.shell
        ? undefined
        : yield* agentScope.wrap({
            command: spawnCommand.command,
            args: spawnCommand.args,
            name: "acp",
            threadId: yield* AgentScopeThreadId,
            env: {
              ...(options.spawn.extendEnv === false ? {} : process.env),
              ...options.spawn.env,
            },
          });
    const scopedSpawnCommand =
      scopedLaunch === undefined ? spawnCommand : { ...scopedLaunch, shell: false };
    // Finalizers run in reverse order: reap detached work after terminating the agent.
    const scopeUnit = scopedLaunch?.unit;
    let agentWasKilled = false;
    let stoppingAgent = false;
    const stopScope =
      scopeUnit === undefined
        ? Effect.void
        : yield* Effect.cached(Effect.suspend(() => agentScope.stop(scopeUnit, agentWasKilled)));
    yield* Scope.addFinalizer(runtimeScope, stopScope);
    const containedSpawnCommand =
      linuxCgroupLease === undefined
        ? scopedSpawnCommand
        : {
            ...wrapCommandForLinuxCgroup(
              linuxCgroupLease,
              containedTargetCommand,
              spawnCommand.args,
            ),
            shell: false,
          };
    const spawnEnvironment =
      linuxCgroupLease === undefined
        ? options.spawn.env
        : {
            ...options.spawn.env,
            ELECTRON_RUN_AS_NODE: "1",
            T3_ACP_CGROUP_WRAPPER: "1",
          };
    const child = yield* spawner
      .spawn(
        ChildProcess.make(containedSpawnCommand.command, containedSpawnCommand.args, {
          ...(options.spawn.cwd ? { cwd: options.spawn.cwd } : {}),
          ...(spawnEnvironment ? { env: spawnEnvironment } : {}),
          extendEnv: options.spawn.extendEnv ?? true,
          ...(options.ownDetachedProcessGroup === undefined
            ? {}
            : { detached: options.ownDetachedProcessGroup }),
          shell: containedSpawnCommand.shell,
          // A retired agent can ignore SIGTERM, keeping its scope open indefinitely.
          forceKillAfter: "5 seconds",
        }),
      )
      .pipe(
        Effect.provideService(Scope.Scope, runtimeScope),
        Effect.mapError(
          (cause) =>
            new EffectAcpErrors.AcpSpawnError({
              command: options.spawn.command,
              cause,
            }),
        ),
      );

    // Descendants can inherit stdout on any platform. Bound the output drain
    // after raw exit so the protocol terminates even when EOF never arrives.
    const stdoutDrainExpired = yield* Deferred.make<void>();
    yield* child.exitCode.pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          agentWasKilled = !stoppingAgent && agentExitWasSigkill(error);
        }),
      ),
      Effect.andThen(stopScope.pipe(Effect.forkIn(runtimeScope))),
      Effect.andThen(Effect.sleep("1 second")),
      Effect.andThen(Deferred.succeed(stdoutDrainExpired, undefined)),
      Effect.forkIn(runtimeScope),
    );

    const posixOwnershipLedger = new Map<string, AcpOwnedPosixProcess>();
    const posixOwnershipFrontier = new Map<number, AcpOwnedPosixProcess>();
    const posixOwnershipChildQueues = new Map<number, Array<number>>();
    const posixOwnershipRoot: AcpPosixOwnershipRoot = { value: undefined };
    const posixController =
      options.ownDescendantProcessGroups === true
        ? yield* Effect.try({
            try: () => {
              if (options.posixProcessTreeController !== undefined) {
                return options.posixProcessTreeController;
              }
              if (options.processGroupPlatform === undefined) {
                throw new AcpProcessGroupTerminationError({
                  detail: "POSIX ACP descendant ownership requires a supported host platform",
                });
              }
              return makePosixProcessTreeController(options.processGroupPlatform);
            },
            catch: (cause) =>
              new EffectAcpErrors.AcpSpawnError({ command: options.spawn.command, cause }),
          })
        : undefined;
    if (posixController !== undefined) {
      const ownership = {
        childQueues: posixOwnershipChildQueues,
        controller: posixController,
        frontier: posixOwnershipFrontier,
        ledger: posixOwnershipLedger,
        root: posixOwnershipRoot,
        rootPid: Number(child.pid),
      };
      yield* Effect.try({
        try: () => observePosixOwnershipLedger(ownership),
        catch: (cause) =>
          new EffectAcpErrors.AcpSpawnError({ command: options.spawn.command, cause }),
      });
      yield* observePosixOwnershipLedgerContinuously(ownership).pipe(Effect.forkIn(runtimeScope));
    }

    const commandStdin =
      options.watchLinuxCommandStdin === true && (yield* HostProcess.Platform) === "linux"
        ? yield* Effect.gen(function* () {
            const controller = posixController ?? makeLinuxProcessTreeController();
            const root = posixOwnershipRoot.value ?? controller.identity(Number(child.pid));
            if (root === undefined) return;
            return makeLinuxCommandStdin({
              platform: "linux",
              arch: yield* HostProcess.Architecture,
              root: () => root,
              owned: () => readLinuxOwnedSubtree(controller, root, linuxCgroupLease),
            });
          })
        : undefined;

    const signalOwnedProcessGroup = (signal: NodeJS.Signals) =>
      Effect.try({
        try: () => {
          signalProcessGroup(Number(child.pid), signal);
          return true;
        },
        catch: (cause) =>
          new AcpProcessGroupTerminationError({
            cause,
            detail: `Failed to signal ACP process group ${child.pid} with ${signal}`,
          }),
      }).pipe(
        Effect.catch((error) => {
          const cause = error.cause as NodeJS.ErrnoException | undefined;
          return cause?.code === "ESRCH" ? Effect.succeed(false) : Effect.fail(error);
        }),
      );
    const terminateWindowsProcessTree =
      options.windowsProcessTreeTerminator ??
      ((pid: number) =>
        terminateWindowsProcessTreeWithTaskkill(pid).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ));
    const terminatePosixProcessTree = (grace: Duration.Input, platformOverride?: NodeJS.Platform) =>
      Effect.gen(function* () {
        const platform = platformOverride ?? options.processGroupPlatform;
        if (platform === undefined || platform === "win32") {
          return yield* new AcpProcessGroupTerminationError({
            detail: "POSIX ACP descendant ownership requires a supported host platform",
          });
        }
        const controller = yield* Effect.try({
          try: () => posixController ?? makePosixProcessTreeController(platform),
          catch: (cause) =>
            isAcpProcessGroupTerminationError(cause)
              ? cause
              : new AcpProcessGroupTerminationError({
                  cause,
                  detail: `Failed to initialize ACP descendant ownership on ${platform}`,
                }),
        });
        yield* terminatePosixOwnedProcessTree({
          controller,
          grace,
          ledger: posixOwnershipLedger,
          root: posixOwnershipRoot,
          rootPid: Number(child.pid),
        });
      });
    const terminateGroup = (grace: Duration.Input) =>
      Effect.gen(function* () {
        const groupExisted = yield* signalOwnedProcessGroup("SIGTERM");
        if (!groupExisted) return;
        if (grace !== 0) {
          yield* Effect.sleep(grace);
        }
        yield* signalOwnedProcessGroup("SIGKILL");
      });
    // The tree is read in steps, so a child that detaches itself quickly can be missed. The
    // agent's scope holds every one of them, as the private lease does, and has the last word.
    const terminateDescendants = (grace: Duration.Input, platformOverride?: NodeJS.Platform) =>
      Effect.gen(function* () {
        // An idle agent closes, and what it left running goes on.
        const goesOn = scopeUnit === undefined ? undefined : agentScope.goesOn?.(scopeUnit);
        if (goesOn && (yield* goesOn)) return yield* terminateGroup(grace);
        const tree = yield* Effect.exit(terminatePosixProcessTree(grace, platformOverride));
        if (scopeUnit === undefined || !agentScope.end) return yield* tree;
        if (yield* agentScope.end(scopeUnit)) return;
        return yield* new AcpProcessGroupTerminationError({
          detail: `Processes of ACP scope ${scopeUnit} are still running after SIGKILL`,
        });
      });
    const terminateOwnedProcessGroupImpl = Effect.gen(function* () {
      if (options.ownDetachedProcessGroup !== true) return;
      stoppingAgent = true;
      if (options.processGroupPlatform === undefined) {
        return yield* new AcpProcessGroupTerminationError({
          detail: "Detached ACP process-group ownership requires a host platform",
        });
      }
      if (options.processGroupPlatform === "win32") {
        return yield* terminateWindowsProcessTree(Number(child.pid));
      }
      if (linuxCgroupLease !== undefined) {
        if (posixController !== undefined) {
          yield* Effect.sync(() =>
            signalLinuxCgroupRootTerm({
              controller: posixController,
              lease: linuxCgroupLease,
              root: posixOwnershipRoot,
            }),
          );
        }
        const grace = options.processGroupTerminationGrace ?? "1 second";
        if (grace !== 0) yield* Effect.sleep(grace);
        return yield* terminateLinuxCgroupLease(linuxCgroupLease);
      }
      if (options.ownDescendantProcessGroups === true) {
        return yield* terminateDescendants(options.processGroupTerminationGrace ?? "1 second");
      }
      yield* terminateGroup(options.processGroupTerminationGrace ?? "1 second");
    }).pipe(withWallClock);
    const terminateProcessGroup = yield* Effect.cached(
      Effect.uninterruptible(terminateOwnedProcessGroupImpl),
    );
    if (options.ownDetachedProcessGroup === true) {
      const hostPlatform = yield* HostProcess.Platform;
      const forceTerminateOwnedProcessGroup =
        hostPlatform === "win32"
          ? terminateWindowsProcessTreeWithTaskkill(Number(child.pid)).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            )
          : linuxCgroupLease !== undefined
            ? terminateLinuxCgroupLease(linuxCgroupLease)
            : options.ownDescendantProcessGroups === true
              ? terminateDescendants(0, hostPlatform)
              : signalOwnedProcessGroup("SIGKILL").pipe(Effect.asVoid);
      yield* Scope.addFinalizer(
        runtimeScope,
        Effect.uninterruptible(
          Effect.suspend(() => {
            stoppingAgent = true;
            return forceTerminateOwnedProcessGroup;
          }),
        ).pipe(Effect.ignoreCause({ log: true })),
      );
    }
    yield* child.stderr.pipe(
      Stream.decodeText(),
      Stream.runForEach((chunk) =>
        Ref.update(stderrTailRef, (current) => appendAcpStderrTail(current, chunk)).pipe(
          Effect.andThen(
            options.onStderr ? options.onStderr(chunk.slice(-maxStderrChunkLength)) : Effect.void,
          ),
          Effect.catch((error) =>
            Effect.gen(function* () {
              yield* Deferred.fail(stderrFailure, error);
              yield* recordTermination(error);
              stoppingAgent = true;
              yield* child.kill({ forceKillAfter: "1 second" }).pipe(Effect.ignore);
            }),
          ),
        ),
      ),
      Effect.ensuring(Deferred.succeed(stderrDrained, undefined)),
      Effect.ignore,
      Effect.forkIn(runtimeScope),
    );

    // A transform may hold text back until its input ends, so there the end must come first.
    const protocolChild =
      options.transformStdout === undefined
        ? child
        : ChildProcessSpawner.makeHandle({
            ...child,
            stdout: child.stdout.pipe(Stream.interruptWhen(Deferred.await(stdoutDrainExpired))),
          });
    const acpContext = yield* Layer.build(
      EffectAcpClient.layerChildProcess(protocolChild, {
        ...(options.transformStdout
          ? { transformStdout: options.transformStdout }
          : { inputEnd: Deferred.await(stdoutDrainExpired) }),
        // This runtime never hands out the client's raw notifications.
        bufferIncoming: false,
        ...(options.transformSessionUpdate
          ? { transformSessionUpdate: options.transformSessionUpdate }
          : {}),
        ...(options.protocolLogging?.logIncoming !== undefined
          ? { logIncoming: options.protocolLogging.logIncoming }
          : {}),
        ...(options.protocolLogging?.logOutgoing !== undefined
          ? { logOutgoing: options.protocolLogging.logOutgoing }
          : {}),
        ...(options.protocolLogging?.logger ? { logger: options.protocolLogging.logger } : {}),
        ...(options.onIncomingRequest ? { onIncomingRequest: options.onIncomingRequest } : {}),
        onTermination: (error) =>
          recordTermination(error).pipe(
            Effect.andThen(options.onTermination?.(error) ?? Effect.void),
            Effect.ensuring(
              Scope.close(runtimeScope, Exit.fail(error)).pipe(Effect.forkDetach, Effect.asVoid),
            ),
          ),
        ...(options.onOutgoingResponseFailure
          ? { onOutgoingResponseFailure: options.onOutgoingResponseFailure }
          : {}),
        ...(options.onOutgoingResponse ? { onOutgoingResponse: options.onOutgoingResponse } : {}),
      }),
    ).pipe(Effect.provideService(Scope.Scope, runtimeScope));

    const acp = yield* Effect.service(EffectAcpClient.AcpClient).pipe(Effect.provide(acpContext));

    let eventsSkipped = false;
    const processSessionUpdate = (notification: EffectAcpSchema.SessionNotification) =>
      eventsSkipped &&
      notification.update.sessionUpdate !== "config_option_update" &&
      notification.update.sessionUpdate !== "current_mode_update"
        ? Effect.void
        : handleSessionUpdate({
            queue: eventQueue,
            modeStateRef,
            configOptionsRef,
            toolCallsRef,
            shownToolCallIds,
            assistantSegmentRef,
            assistantItemRuntimeId,
            params: notification,
          });

    const forwardSessionUpdate = (
      notification: EffectAcpSchema.SessionNotification,
      startState: AcpStartState,
    ) =>
      // One runtime projects one root ACP session. Child-session updates need
      // explicit lineage routing and must never be flattened into this stream.
      startState._tag !== "Started" ||
      notification.sessionId !== startState.result.sessionId ||
      (!Ref.getUnsafe(assistantUpdatesOpenRef) &&
        (notification.update.sessionUpdate === "agent_message_chunk" ||
          notification.update.sessionUpdate === "agent_thought_chunk"))
        ? Effect.void
        : processSessionUpdate(notification);
    // Sessions being opened on an agent that already runs one.
    let openingSessions = 0;
    const openingTargetSessionIds = new Map<string, { count: number; minWireSequence: number }>();
    const withResponseSequence = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        let responseSequence: number | undefined;
        const result = yield* effect.pipe(
          Effect.provideService(EffectAcpProtocol.AcpResponseSequence, (sequence) => {
            responseSequence = sequence;
          }),
        );
        return { result, responseSequence };
      });
    const applyStartupMetadata = Effect.fnUntraced(function* (
      sessionId: string,
      setupResponse:
        | EffectAcpSchema.ForkSessionResponse
        | EffectAcpSchema.LoadSessionResponse
        | EffectAcpSchema.NewSessionResponse
        | EffectAcpSchema.ResumeSessionResponse,
      responseSequence: number | undefined,
      minWireSequence = 0,
    ) {
      const responseMode = parseSessionModeState(setupResponse);
      const entries = yield* Ref.modify(startupMetadataRef, (current) => {
        const matching: typeof current extends ReadonlyArray<infer T> ? Array<T> : never = [];
        const remaining: typeof current extends ReadonlyArray<infer T> ? Array<T> : never = [];
        for (const entry of current) {
          if (entry.notification.sessionId === sessionId) matching.push(entry);
          else remaining.push(entry);
        }
        return [matching, remaining] as const;
      });
      for (const { notification, wireSequence } of entries) {
        if (wireSequence <= minWireSequence) continue;
        // Updates that arrived on the wire before the RPC reply are older than the reply itself;
        // updates after the reply happened later and must always win.
        if (responseSequence !== undefined && wireSequence < responseSequence) {
          if (
            notification.update.sessionUpdate === "current_mode_update" &&
            responseMode !== undefined
          ) {
            continue;
          }
          if (notification.update.sessionUpdate === "config_option_update") {
            if (setupResponse.configOptions != null) continue;
            if (responseMode !== undefined) {
              const patched = withCurrentModeOption(
                notification.update.configOptions,
                responseMode.currentModeId,
              );
              const patchedMode = parseSessionModeState({ configOptions: patched });
              if (
                patchedMode !== undefined &&
                patchedMode.currentModeId !== responseMode.currentModeId
              ) {
                continue;
              }
              yield* processSessionUpdate({
                ...notification,
                update: { ...notification.update, configOptions: patched },
              });
              continue;
            }
          }
        }
        yield* processSessionUpdate(notification);
      }
    });
    const handleUpdateAroundStart = (notification: EffectAcpSchema.SessionNotification) =>
      Effect.gen(function* () {
        const wireSequence = acp.raw.incomingWireSequence();
        const gate = Ref.getUnsafe(sessionLoadGateRef);
        // A different session can still have an in-flight prompt while this
        // load replays history, so quarantine only the loading session.
        const loadingThisSession =
          Option.isSome(gate) &&
          gate.value.active &&
          notification.sessionId === gate.value.sessionId;
        if (
          loadingThisSession &&
          sessionUpdateCountsAsLoadReplayActivity(notification, gate.value.sessionId)
        ) {
          const lastActivityAtNanos = yield* Clock.monotonicTimeNanos;
          yield* Ref.set(
            sessionLoadGateRef,
            Option.some({
              ...gate.value,
              lastActivityAtNanos,
            }),
          );
        }
        if (sessionUpdateIsReplay(notification)) {
          return;
        }
        const startState = Ref.getUnsafe(startStateRef);
        const reopeningActiveSession =
          startState._tag === "Started" &&
          notification.sessionId === startState.result.sessionId &&
          (openingTargetSessionIds.get(notification.sessionId)?.count ?? 0) > 0;
        if (
          isStartupMetadataUpdate(notification) &&
          (startState._tag === "Starting" ||
            (openingSessions > 0 &&
              (startState._tag !== "Started" ||
                notification.sessionId !== startState.result.sessionId ||
                reopeningActiveSession)))
        ) {
          yield* Ref.update(startupMetadataRef, (current) =>
            [
              ...current.filter(
                (previous) =>
                  previous.notification.sessionId !== notification.sessionId ||
                  previous.notification.update.sessionUpdate !== notification.update.sessionUpdate,
              ),
              { notification, wireSequence },
            ].slice(-maxStartupMetadataUpdates),
          );
        }
        if (startState._tag === "Starting") return;
        if (reopeningActiveSession && isStartupMetadataUpdate(notification)) return;
        if (loadingThisSession) {
          if (notification.update.sessionUpdate === "config_option_update") {
            const candidateConfigOptions = notification.update.configOptions;
            yield* Ref.update(sessionLoadGateRef, (current) =>
              Option.isSome(current)
                ? Option.some({ ...current.value, candidateConfigOptions })
                : current,
            );
          }
          return;
        }
        yield* forwardSessionUpdate(notification, startState);
      });
    yield* acp.handleSessionUpdate((notification) =>
      notificationSemaphore.withPermit(
        Effect.suspend(() => {
          if (Option.isSome(Ref.getUnsafe(terminationErrorRef))) return Effect.void;
          const startState = Ref.getUnsafe(startStateRef);
          // Nearly every update belongs to a started session that loads no history.
          return startState._tag === "Started" &&
            openingSessions === 0 &&
            Option.isNone(Ref.getUnsafe(sessionLoadGateRef))
            ? sessionUpdateIsReplay(notification)
              ? Effect.void
              : forwardSessionUpdate(notification, startState)
            : handleUpdateAroundStart(notification);
        }),
      ),
    );
    yield* Scope.addFinalizer(
      runtimeScope,
      Ref.set(stoppingRef, true).pipe(Effect.andThen(Deferred.succeed(runtimeClosed, undefined))),
    );
    const initializeClientCapabilities = {
      fs: {
        readTextFile: false,
        writeTextFile: false,
        ...options.clientCapabilities?.fs,
      },
      terminal: options.clientCapabilities?.terminal ?? false,
      // ACP v1 agents send session notices only to clients that advertise them; v2 needs no capability.
      session: { ...(options.clientCapabilities?.session ?? {}), notices: {} },
      // MiniMax Code sends the plan it wants approved only to clients that say they show plans.
      plan: {},
      ...(options.clientCapabilities?.auth ? { auth: options.clientCapabilities.auth } : {}),
      ...(options.clientCapabilities?.elicitation
        ? { elicitation: options.clientCapabilities.elicitation }
        : {}),
      ...(options.clientCapabilities?._meta ? { _meta: options.clientCapabilities._meta } : {}),
    } satisfies NonNullable<EffectAcpSchema.InitializeRequest["clientCapabilities"]>;

    const getStartedState = Effect.gen(function* () {
      yield* ensureConnected;
      const state = yield* Ref.get(startStateRef);
      if (state._tag === "Started") {
        return state.result;
      }
      return yield* new EffectAcpErrors.AcpTransportError({
        detail: "ACP session runtime has not been started",
        cause: "ACP session runtime has not been started",
      });
    });

    const validateConfigOptionValue = (
      configId: string,
      value: string | boolean,
      allowUnlistedValue = false,
    ): Effect.Effect<void, EffectAcpErrors.AcpError> =>
      Effect.gen(function* () {
        const configOptions = yield* Ref.get(configOptionsRef);
        const configOption = findSessionConfigOption(configOptions, configId);
        if (!configOption) {
          return;
        }
        if (configOption.type === "boolean") {
          if (typeof value === "boolean") {
            return;
          }
          return yield* new EffectAcpErrors.AcpRequestError({
            code: -32602,
            errorMessage: `Invalid value ${formatConfigOptionValue(value)} for session config option "${configOption.id}": expected boolean`,
            data: {
              configId: configOption.id,
              expectedType: "boolean",
              receivedValue: value,
            },
          });
        }
        if (typeof value !== "string") {
          return yield* new EffectAcpErrors.AcpRequestError({
            code: -32602,
            errorMessage: `Invalid value ${formatConfigOptionValue(value)} for session config option "${configOption.id}": expected string`,
            data: {
              configId: configOption.id,
              expectedType: "string",
              receivedValue: value,
            },
          });
        }
        const allowedValues = collectSessionConfigOptionValues(configOption);
        if (allowUnlistedValue || allowedValues.includes(value)) {
          return;
        }
        if (
          configOption === findModelConfigOption(configOptions) &&
          options.customModels?.includes(value)
        ) {
          return;
        }
        return yield* new EffectAcpErrors.AcpRequestError({
          code: -32602,
          errorMessage: `Invalid value ${formatConfigOptionValue(value)} for session config option "${configOption.id}": expected one of ${allowedValues.join(", ")}`,
          data: {
            configId: configOption.id,
            allowedValues,
            receivedValue: value,
          },
        });
      });

    const updateConfigOptions = Effect.fn("AcpSessionRuntime.updateConfigOptions")(function* (
      response:
        | EffectAcpSchema.SetSessionConfigOptionResponse
        | EffectAcpSchema.ForkSessionResponse
        | EffectAcpSchema.LoadSessionResponse
        | EffectAcpSchema.NewSessionResponse
        | EffectAcpSchema.ResumeSessionResponse,
    ) {
      const configOptions = sessionConfigOptionsFromSetup(response);
      yield* Ref.set(configOptionsRef, configOptions);
      // One changed option can move the others: a new model can start in another mode.
      yield* Ref.update(
        modeStateRef,
        (current) => parseSessionModeState({ configOptions }) ?? current,
      );
      yield* Queue.offer(eventQueue, {
        _tag: "ConfigOptionsUpdated",
        configOptions,
        rawPayload: response,
      });
    });

    const updateCurrentModeId = (modeId: string): Effect.Effect<void> =>
      Ref.update(modeStateRef, (current) =>
        current ? { ...current, currentModeId: modeId } : current,
      );

    const adoptSession = (
      sessionId: string,
      sessionSetupResult:
        | EffectAcpSchema.ForkSessionResponse
        | EffectAcpSchema.LoadSessionResponse
        | EffectAcpSchema.NewSessionResponse
        | EffectAcpSchema.ResumeSessionResponse,
    ): Effect.Effect<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError> =>
      Effect.gen(function* () {
        const current = yield* getStartedState;
        const meta = sessionSetupResult._meta;
        const syntheticReplayIdle =
          meta !== null &&
          typeof meta === "object" &&
          !Array.isArray(meta) &&
          (meta as { readonly t3SessionLoadReady?: unknown }).t3SessionLoadReady === "replay_idle";
        const extractedModelConfigId = extractModelConfigId(sessionSetupResult);
        const nextModelConfigId =
          extractedModelConfigId ?? (syntheticReplayIdle ? current.modelConfigId : undefined);
        const nextModeState = parseSessionModeState(sessionSetupResult);
        if (nextModeState !== undefined) {
          yield* Ref.set(modeStateRef, nextModeState);
        } else if (!syntheticReplayIdle) {
          yield* Ref.set(modeStateRef, undefined);
        }
        // Synthetic replay-idle load responses only carry initialize model/mode
        // meta; preserve live configOptions so setConfigOption still validates.
        if (
          sessionSetupResult.configOptions !== undefined &&
          sessionSetupResult.configOptions !== null
        ) {
          yield* Ref.set(configOptionsRef, sessionConfigOptionsFromSetup(sessionSetupResult));
        } else if (!syntheticReplayIdle) {
          yield* Ref.set(configOptionsRef, sessionConfigOptionsFromSetup(sessionSetupResult));
        }
        const nextState = {
          sessionId,
          initializeResult: current.initializeResult,
          sessionSetupResult,
          modelConfigId: nextModelConfigId,
        } satisfies AcpStartedState;
        yield* Ref.set(toolCallsRef, new Map());
        yield* Ref.set(assistantSegmentRef, { nextSegmentIndex: 0 });
        yield* Ref.set(startStateRef, { _tag: "Started", result: nextState });
        return nextState;
      });

    /** Adopts the session `request` opens, with the settings the agent reported for it meanwhile. */
    const openSession = <
      A extends
        | EffectAcpSchema.ForkSessionResponse
        | EffectAcpSchema.LoadSessionResponse
        | EffectAcpSchema.NewSessionResponse
        | EffectAcpSchema.ResumeSessionResponse,
    >(
      request: Effect.Effect<A, EffectAcpErrors.AcpError>,
      sessionIdOf: (response: A) => string,
      targetSessionId?: string,
    ): Effect.Effect<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError> =>
      Effect.acquireUseRelease(
        notificationSemaphore.withPermit(
          Effect.sync(() => {
            const wireSequence = acp.raw.incomingWireSequence();
            openingSessions++;
            if (targetSessionId !== undefined) {
              const existing = openingTargetSessionIds.get(targetSessionId);
              if (existing !== undefined) {
                existing.count += 1;
              } else {
                openingTargetSessionIds.set(targetSessionId, {
                  count: 1,
                  minWireSequence: wireSequence,
                });
              }
            }
            return wireSequence;
          }),
        ),
        (startedWireSequence) =>
          withResponseSequence(request).pipe(
            Effect.flatMap(({ result: response, responseSequence }) =>
              notificationSemaphore.withPermit(
                adoptSession(sessionIdOf(response), response).pipe(
                  Effect.tap((adopted) =>
                    applyStartupMetadata(
                      adopted.sessionId,
                      response,
                      responseSequence,
                      startedWireSequence,
                    ),
                  ),
                ),
              ),
            ),
          ),
        (startedWireSequence, exit) =>
          notificationSemaphore.withPermit(
            Effect.gen(function* () {
              openingSessions--;
              let replaySince = startedWireSequence;
              if (targetSessionId !== undefined) {
                const entry = openingTargetSessionIds.get(targetSessionId);
                const remaining = (entry?.count ?? 1) - 1;
                if (remaining <= 0) {
                  if (entry !== undefined) replaySince = entry.minWireSequence;
                  openingTargetSessionIds.delete(targetSessionId);
                } else if (entry !== undefined) {
                  entry.count = remaining;
                }
              }
              const startState = Ref.getUnsafe(startStateRef);
              const targetSettled =
                targetSessionId !== undefined && !openingTargetSessionIds.has(targetSessionId);
              // The running chat goes on after it could not be reopened, in the mode it reported.
              if (
                Exit.isFailure(exit) &&
                targetSettled &&
                startState._tag === "Started" &&
                startState.result.sessionId === targetSessionId
              ) {
                for (const { notification, wireSequence } of Ref.getUnsafe(startupMetadataRef)) {
                  if (notification.sessionId !== targetSessionId) continue;
                  if (wireSequence > replaySince) yield* processSessionUpdate(notification);
                }
              }
              if (openingSessions === 0 && startState._tag !== "Starting") {
                yield* Ref.set(startupMetadataRef, []);
              } else if (targetSettled) {
                yield* Ref.update(startupMetadataRef, (current) =>
                  current.filter((entry) => entry.notification.sessionId !== targetSessionId),
                );
              }
            }),
          ),
      );

    const runLoadSessionWithReplayIdle = (
      loadPayload: EffectAcpSchema.LoadSessionRequest,
      initializeResult: EffectAcpSchema.InitializeResponse,
    ): Effect.Effect<EffectAcpSchema.LoadSessionResponse, EffectAcpErrors.AcpError> =>
      sessionLoadSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const sessionLoadTimeout = Duration.fromInputUnsafe(
            options.sessionLoadTimeout ?? defaultSessionLoadTimeout,
          );
          const sessionLoadReplayIdleGap = Duration.fromInputUnsafe(
            options.sessionLoadReplayIdleGap ?? defaultSessionLoadReplayIdleGap,
          );

          yield* Ref.set(
            sessionLoadGateRef,
            Option.some({
              active: true,
              sessionId: loadPayload.sessionId,
              lastActivityAtNanos: undefined,
              idleGap: sessionLoadReplayIdleGap,
              initializeResult,
            }),
          );

          return yield* Effect.gen(function* () {
            yield* logRequest({
              method: "session/load",
              payload: loadPayload,
              status: "started",
            });

            const loadSession = acp.agent.loadSession(loadPayload);
            // A long history can take longer than the limit to arrive, and giving up loses the
            // agent's own memory of the chat. So the limit counts from the last piece of it.
            const requestedAtNanos = yield* Clock.monotonicTimeNanos;
            const replayStopped = Effect.gen(function* () {
              while (true) {
                const gate = Ref.getUnsafe(sessionLoadGateRef);
                const lastActivityAtNanos = Option.isSome(gate)
                  ? gate.value.lastActivityAtNanos
                  : undefined;
                const leftNanos =
                  (lastActivityAtNanos ?? requestedAtNanos) +
                  Duration.toNanosUnsafe(sessionLoadTimeout) -
                  (yield* Clock.monotonicTimeNanos);
                if (leftNanos <= 0n) return;
                yield* Effect.sleep(Duration.nanos(leftNanos));
              }
            });
            const loadOrReplayIdle =
              options.sessionLoadReplayIdleReadiness === true
                ? Effect.gen(function* () {
                    const idleFiber = yield* waitForSessionLoadReplayIdle({
                      gateRef: sessionLoadGateRef,
                    }).pipe(Effect.forkIn(runtimeScope));
                    return yield* Effect.raceFirst(loadSession, Fiber.join(idleFiber)).pipe(
                      Effect.ensuring(Fiber.interrupt(idleFiber).pipe(Effect.ignore)),
                    );
                  })
                : loadSession;
            const loaded = yield* Effect.raceFirst(
              loadOrReplayIdle,
              replayStopped.pipe(
                Effect.andThen(
                  Effect.fail(
                    new EffectAcpErrors.AcpTransportError({
                      operation: "call-rpc",
                      method: "session/load",
                      detail: "session/load timed out waiting for RPC response or replay idle gap",
                      cause: undefined,
                    }),
                  ),
                ),
              ),
            ).pipe(
              Effect.catch((error) =>
                enrichProcessExitWithStderr(error).pipe(Effect.flatMap(Effect.fail)),
              ),
              Effect.tap((result) =>
                logRequest({
                  method: "session/load",
                  payload: loadPayload,
                  status: "succeeded",
                  result,
                }),
              ),
              Effect.onError((cause) =>
                logRequest({
                  method: "session/load",
                  payload: loadPayload,
                  status: "failed",
                  cause,
                }),
              ),
            );

            const gate = yield* Ref.get(sessionLoadGateRef);
            const candidateConfigOptions = Option.isSome(gate)
              ? gate.value.candidateConfigOptions
              : undefined;
            const loadedMode = parseSessionModeState(loaded);
            const syncedCandidate =
              candidateConfigOptions === undefined || loadedMode === undefined
                ? candidateConfigOptions
                : withCurrentModeOption(candidateConfigOptions, loadedMode.currentModeId);
            return loaded.configOptions == null && syncedCandidate !== undefined
              ? { ...loaded, configOptions: syncedCandidate }
              : loaded;
          }).pipe(Effect.ensuring(Ref.set(sessionLoadGateRef, Option.none())));
        }),
      );

    // Settings whose last change the agent has not answered. It may still apply them, so what is
    // known here can be wrong and the next change is sent even when it looks like no change.
    const unansweredChanges = new Set<string>();
    const awaitingAnswer = <A, E, R>(setting: string, request: Effect.Effect<A, E, R>) =>
      Effect.suspend(() => {
        unansweredChanges.add(setting);
        return request.pipe(
          Effect.onExit((exit) =>
            Effect.sync(() => {
              if (!Exit.hasInterrupts(exit)) unansweredChanges.delete(setting);
            }),
          ),
        );
      });

    const setConfigOption = (
      configId: string,
      value: string | boolean,
      selectionOptions?: { readonly allowUnlistedValue?: boolean; readonly force?: boolean },
    ): Effect.Effect<EffectAcpSchema.SetSessionConfigOptionResponse, EffectAcpErrors.AcpError> =>
      validateConfigOptionValue(
        configId,
        value,
        selectionOptions?.allowUnlistedValue === true,
      ).pipe(
        Effect.flatMap(() => getStartedState),
        Effect.flatMap((started) =>
          Ref.get(configOptionsRef).pipe(
            Effect.flatMap((configOptions) => {
              const existing = findSessionConfigOption(configOptions, configId);
              if (
                selectionOptions?.force !== true &&
                existing &&
                configOptionCurrentValueMatches(existing, value) &&
                !unansweredChanges.has(configId)
              ) {
                return Effect.succeed({
                  configOptions,
                } satisfies EffectAcpSchema.SetSessionConfigOptionResponse);
              }
              const requestPayload =
                typeof value === "boolean"
                  ? ({
                      sessionId: started.sessionId,
                      configId,
                      type: "boolean",
                      value,
                    } satisfies EffectAcpSchema.SetSessionConfigOptionRequest)
                  : ({
                      sessionId: started.sessionId,
                      configId,
                      value: String(value),
                    } satisfies EffectAcpSchema.SetSessionConfigOptionRequest);
              return awaitingAnswer(
                configId,
                runLoggedRequest(
                  "session/set_config_option",
                  requestPayload,
                  acp.agent.setSessionConfigOption(requestPayload),
                ),
              ).pipe(Effect.tap((response) => updateConfigOptions(response)));
            }),
          ),
        ),
      );

    const initializeOnce = Effect.gen(function* () {
      const initializePayload = {
        protocolVersion: 2,
        clientCapabilities: initializeClientCapabilities,
        clientInfo: options.clientInfo,
        ...(options.initializeMeta === undefined ? {} : { _meta: options.initializeMeta }),
      } satisfies EffectAcpSchema.InitializeRequest;

      const initializeResult = yield* runLoggedRequest(
        "initialize",
        initializePayload,
        acp.agent.initialize(initializePayload),
      );
      yield* options.onInitialized?.(initializeResult) ?? Effect.void;
      return initializeResult;
    });

    const initialize = Effect.gen(function* () {
      yield* ensureConnected;
      const deferred = yield* Deferred.make<
        EffectAcpSchema.InitializeResponse,
        EffectAcpErrors.AcpError
      >();
      const effect = yield* Ref.modify(initializeStateRef, (state) => {
        switch (state._tag) {
          case "Started":
            return [Effect.succeed(state.result), state] as const;
          case "Starting":
            return [Deferred.await(state.deferred), state] as const;
          case "NotStarted":
            return [
              initializeOnce.pipe(
                Effect.tap((result) =>
                  Ref.set(initializeStateRef, { _tag: "Started", result }).pipe(
                    Effect.andThen(Deferred.succeed(deferred, result)),
                  ),
                ),
                Effect.onError((cause) =>
                  Deferred.failCause(deferred, cause).pipe(
                    Effect.andThen(Ref.set(initializeStateRef, { _tag: "NotStarted" })),
                  ),
                ),
              ),
              { _tag: "Starting", deferred } satisfies AcpInitializeState,
            ] as const;
        }
      });
      return yield* effect;
    });

    const sessionMcpServers = (
      initializeResult: EffectAcpSchema.InitializeResponse,
      activationOptions?: AcpSessionActivationOptions,
    ): ReadonlyArray<EffectAcpSchema.McpServer> => {
      const acpServers = activationOptions?.acpMcpServers ?? options.acpMcpServers ?? [];
      const servers =
        initializeResult.agentCapabilities?.mcpCapabilities?.acp === true && acpServers.length > 0
          ? acpServers
          : (activationOptions?.mcpServers ?? options.mcpServers ?? []);
      const supported =
        options.acceptsUnadvertisedHttpMcp ||
        initializeResult.agentCapabilities?.mcpCapabilities?.http === true
          ? servers
          : servers.flatMap((server) =>
              !isHttpMcpServer(server)
                ? [server]
                : options.bridgeHttpMcpServer === undefined
                  ? []
                  : [options.bridgeHttpMcpServer(server)],
            );
      return options.mapMcpServers?.(supported, initializeResult) ?? supported;
    };

    const createSession = (
      initializeResult: EffectAcpSchema.InitializeResponse,
      activationOptions?: AcpSessionActivationOptions,
    ) => {
      const payload = {
        cwd: options.cwd,
        mcpServers: sessionMcpServers(initializeResult, activationOptions),
        ...(options.additionalDirectories?.length
          ? { additionalDirectories: options.additionalDirectories }
          : {}),
      } satisfies EffectAcpSchema.NewSessionRequest;
      return runLoggedRequest("session/new", payload, acp.agent.createSession(payload));
    };

    const startOnce = Effect.gen(function* () {
      const initializeResult = yield* initialize;

      const authenticateAfterRequired = (
        authRequiredError: EffectAcpErrors.AcpError,
      ): Effect.Effect<void, EffectAcpErrors.AcpError> =>
        Effect.gen(function* () {
          const configuredAuthMethodId = options.authMethodId?.trim();
          const authMethod = selectAcpAgentAuthMethod(
            initializeResult.authMethods,
            configuredAuthMethodId,
          );
          if (
            configuredAuthMethodId &&
            initializeResult.authMethods !== undefined &&
            authMethod === undefined
          ) {
            return yield* new EffectAcpErrors.AcpTransportError({
              detail: `ACP agent did not advertise configured authentication method "${configuredAuthMethodId}"`,
              cause: { configuredAuthMethodId, authMethods: initializeResult.authMethods },
            });
          }
          if (
            authMethod !== undefined &&
            authMethod.type !== undefined &&
            authMethod.type !== "agent"
          ) {
            return yield* new EffectAcpErrors.AcpTransportError({
              detail: `ACP authentication method "${authMethod.id}" requires ${authMethod.type} authentication, which cannot run inside a headless provider session`,
              cause: authMethod,
            });
          }

          const authMethodId = authMethod?.id ?? configuredAuthMethodId;
          if (!authMethodId) {
            return yield* authRequiredError;
          }

          const authenticatePayload = {
            methodId: authMethodId,
          } satisfies EffectAcpSchema.AuthenticateRequest;
          yield* runLoggedRequest(
            "authenticate",
            authenticatePayload,
            acp.agent.authenticate(authenticatePayload),
          );
        });

      const additionalDirectories = options.additionalDirectories?.length
        ? { additionalDirectories: options.additionalDirectories }
        : {};

      // An exit or EOF can arrive without an RPC method. Only a disconnect during
      // activation should trigger the adapter's fresh-session fallback.
      const activationFailure = (method: "session/resume" | "session/load") =>
        Effect.mapError((error: EffectAcpErrors.AcpError) =>
          error._tag === "AcpProcessExitedError" ||
          error._tag === "AcpInputStreamEndedError" ||
          (error._tag === "AcpTransportError" && error.method === undefined)
            ? new EffectAcpErrors.AcpTransportError({
                method,
                operation: "call-rpc",
                cause: error,
              })
            : error,
        );

      const setupSession = Effect.gen(function* () {
        let sessionId: string;
        let sessionSetupResult:
          | EffectAcpSchema.LoadSessionResponse
          | EffectAcpSchema.NewSessionResponse
          | EffectAcpSchema.ResumeSessionResponse;
        if (options.resumeSessionId) {
          sessionId = options.resumeSessionId;
          const canLoad = initializeResult.agentCapabilities?.loadSession === true;
          const canResume = initializeResult.agentCapabilities?.sessionCapabilities?.resume != null;
          if (options.resumeMethod === "resume" && canResume) {
            const resumePayload = {
              sessionId,
              cwd: options.cwd,
              ...additionalDirectories,
              mcpServers: sessionMcpServers(initializeResult),
            } satisfies EffectAcpSchema.ResumeSessionRequest;
            sessionSetupResult = yield* runLoggedRequest(
              "session/resume",
              resumePayload,
              acp.agent.resumeSession(resumePayload),
            ).pipe(activationFailure("session/resume"));
          } else if (canLoad) {
            const loadPayload = {
              sessionId,
              cwd: options.cwd,
              ...additionalDirectories,
              mcpServers: sessionMcpServers(initializeResult),
            } satisfies EffectAcpSchema.LoadSessionRequest;
            sessionSetupResult = yield* runLoadSessionWithReplayIdle(
              loadPayload,
              initializeResult,
            ).pipe(activationFailure("session/load"));
          } else if (canResume) {
            const resumePayload = {
              sessionId,
              cwd: options.cwd,
              ...additionalDirectories,
              mcpServers: sessionMcpServers(initializeResult),
            } satisfies EffectAcpSchema.ResumeSessionRequest;
            sessionSetupResult = yield* runLoggedRequest(
              "session/resume",
              resumePayload,
              acp.agent.resumeSession(resumePayload),
            ).pipe(activationFailure("session/resume"));
          } else {
            return yield* new EffectAcpErrors.AcpRequestError({
              code: -32601,
              errorMessage:
                "This agent cannot go on with an earlier conversation. Start a new chat with it.",
            });
          }
        } else {
          const created = yield* createSession(initializeResult);
          sessionId = created.sessionId;
          sessionSetupResult = created;
        }

        return { sessionId, sessionSetupResult };
      });

      if (options.authenticateEagerly === true) {
        // The configured method is authoritative here: Antigravity accepts
        // methods (API key, Vertex) it does not list in `initialize`.
        const authenticatePayload = {
          methodId: options.authMethodId ?? "",
        } satisfies EffectAcpSchema.AuthenticateRequest;
        yield* runLoggedRequest(
          "authenticate",
          authenticatePayload,
          acp.agent.authenticate(authenticatePayload),
        );
      }
      const {
        result: { sessionId, sessionSetupResult },
        responseSequence,
      } = yield* withResponseSequence(setupSession).pipe(
        Effect.catch((error) =>
          !isAcpAuthenticationRequired(error) || options.authenticateOnAuthRequired === false
            ? Effect.fail(error)
            : authenticateAfterRequired(error).pipe(
                Effect.andThen(withResponseSequence(setupSession)),
              ),
        ),
      );

      yield* Ref.set(modeStateRef, parseSessionModeState(sessionSetupResult));
      yield* Ref.set(configOptionsRef, sessionConfigOptionsFromSetup(sessionSetupResult));

      const nextState = {
        sessionId,
        initializeResult,
        sessionSetupResult,
        modelConfigId: extractModelConfigId(sessionSetupResult),
      } satisfies AcpStartedState;
      return { result: nextState, responseSequence };
    });

    const start = Effect.gen(function* () {
      yield* ensureConnected;
      const deferred = yield* Deferred.make<
        AcpSessionRuntimeStartResult,
        EffectAcpErrors.AcpError
      >();
      const effect = yield* Ref.modify(startStateRef, (state) => {
        switch (state._tag) {
          case "Started":
            return [Effect.succeed(state.result), state] as const;
          case "Starting":
            return [Deferred.await(state.deferred), state] as const;
          case "NotStarted":
            return [
              startOnce.pipe(
                Effect.tap(({ result, responseSequence }) =>
                  notificationSemaphore.withPermit(
                    Effect.gen(function* () {
                      const error = yield* Ref.get(terminationErrorRef);
                      if (Option.isSome(error)) {
                        return yield* error.value;
                      }
                      yield* Ref.set(startStateRef, { _tag: "Started", result });
                      yield* applyStartupMetadata(
                        result.sessionId,
                        result.sessionSetupResult,
                        responseSequence,
                      );
                      yield* Deferred.succeed(deferred, result);
                    }),
                  ),
                ),
                Effect.map(({ result }) => result),
                Effect.onError((cause) =>
                  Deferred.failCause(deferred, cause).pipe(
                    Effect.andThen(
                      notificationSemaphore.withPermit(
                        Ref.set(startStateRef, { _tag: "NotStarted" }).pipe(
                          Effect.andThen(
                            openingSessions === 0 ? Ref.set(startupMetadataRef, []) : Effect.void,
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
              { _tag: "Starting", deferred } satisfies AcpStartState,
            ] as const;
        }
      });
      return yield* effect;
    });

    const drainEvents = Effect.gen(function* () {
      if (yield* Ref.get(stoppingRef)) {
        return;
      }
      const acknowledge = yield* Deferred.make<void>();
      yield* notificationSemaphore.withPermit(
        Effect.gen(function* () {
          // Keep a provider's final flushed chunks together until the adapter settles the turn.
          if (Option.isNone(yield* Ref.get(activePromptRef))) {
            yield* Ref.set(assistantUpdatesOpenRef, false);
            yield* closeActiveAssistantSegment({ queue: eventQueue, assistantSegmentRef });
          }
          yield* Queue.offer(eventQueue, { _tag: "EventStreamBarrier", acknowledge });
        }),
      );
      yield* Effect.raceFirst(Deferred.await(acknowledge), Deferred.await(runtimeClosed));
    });

    const retireRuntime = Effect.fn("AcpSessionRuntime.retireRuntime")(function* (
      error: EffectAcpErrors.AcpError,
    ) {
      yield* recordTermination(error);
      stoppingAgent = true;
      yield* child.kill({ forceKillAfter: "1 second" }).pipe(Effect.ignore);
    });

    const cancel = Effect.gen(function* () {
      const started = yield* getStartedState;
      const activePrompt = yield* Ref.get(activePromptRef);
      const cancelPayload = {
        sessionId: started.sessionId,
        ...(options.cancelMeta === undefined ? {} : { _meta: options.cancelMeta }),
      } satisfies EffectAcpSchema.CancelNotification;
      // An agent drops a cancel that reaches it before the prompt it targets, so the cancel waits
      // until the prompt is queued, for at most the cancel timeout.
      const promptQueued = Option.isSome(activePrompt)
        ? awaitPromptQueued(activePrompt.value).pipe(
            Effect.timeoutOption(options.cancelTimeout ?? defaultCancelTimeout),
          )
        : Effect.void;
      if (options.cancelBehavior !== "wait-for-prompt") {
        if (options.interruptPromptOnCancel === false) {
          yield* promptQueued;
          return yield* acp.agent.cancel(cancelPayload);
        }
        if (Option.isSome(activePrompt)) {
          yield* Fiber.interrupt(activePrompt.value.fiber).pipe(Effect.ignore);
        }
        // Write cancel before a replacement prompt can reach the agent.
        yield* acp.agent.cancel(cancelPayload).pipe(Effect.ignore);
        return;
      }

      yield* promptQueued;
      yield* acp.agent.cancel(cancelPayload);
      if (Option.isNone(activePrompt)) {
        return;
      }
      const completed = yield* Effect.gen(function* () {
        const result = yield* Fiber.await(activePrompt.value.fiber);
        yield* Deferred.await(activePrompt.value.completed);
        if (Option.isNone(yield* Ref.get(terminationErrorRef))) {
          yield* drainEvents;
        }
        return result;
      }).pipe(Effect.timeoutOption(options.cancelTimeout ?? defaultCancelTimeout));
      if (Option.isNone(completed)) {
        const error = new EffectAcpErrors.AcpTransportError({
          operation: "call-rpc",
          method: "session/cancel",
          detail: "The ACP agent did not finish cancellation. Its process was stopped.",
          cause: undefined,
        });
        yield* retireRuntime(error);
        return yield* error;
      }
      if (Exit.isFailure(completed.value)) {
        return yield* Effect.failCause(completed.value.cause);
      }
    });

    return {
      ...(commandStdin === undefined ? {} : { commandStdin }),
      scopeUnit,
      forkInRuntime: (work) => Effect.forkIn(work, runtimeScope).pipe(Effect.asVoid),
      isPromptActive: Ref.get(activePromptRef).pipe(Effect.map(Option.isSome)),
      promptGeneration: () => promptGeneration,
      processContainment:
        linuxCgroupLease !== undefined
          ? "cgroup-v2"
          : options.ownDescendantProcessGroups === true
            ? "process-ledger-reduced-guarantee"
            : options.ownDetachedProcessGroup === true
              ? "process-group"
              : "none",
      handleRequestPermission: acp.handleRequestPermission,
      handleElicitation: acp.handleElicitation,
      handleMcpConnect: acp.handleMcpConnect,
      handleMcpMessage: acp.handleMcpMessage,
      handleMcpDisconnect: acp.handleMcpDisconnect,
      handleMcpNotification: acp.handleMcpNotification,
      handleReadTextFile: acp.handleReadTextFile,
      handleWriteTextFile: acp.handleWriteTextFile,
      handleCreateTerminal: acp.handleCreateTerminal,
      handleTerminalOutput: acp.handleTerminalOutput,
      handleTerminalWaitForExit: acp.handleTerminalWaitForExit,
      handleTerminalKill: acp.handleTerminalKill,
      handleTerminalRelease: acp.handleTerminalRelease,
      handleSessionUpdate: acp.handleSessionUpdate,
      isLoadingSession: (sessionId) => {
        const gate = Ref.getUnsafe(sessionLoadGateRef);
        return Option.isSome(gate) && gate.value.sessionId === sessionId;
      },
      handleElicitationComplete: acp.handleElicitationComplete,
      handleUnknownExtRequest: acp.handleUnknownExtRequest,
      handleUnknownExtNotification: acp.handleUnknownExtNotification,
      handleExtRequest: acp.handleExtRequest,
      handleExtNotification: acp.handleExtNotification,
      initialize: () => initialize,
      authenticate: (methodId) =>
        initialize.pipe(
          Effect.andThen(
            runLoggedRequest("authenticate", { methodId }, acp.agent.authenticate({ methodId })),
          ),
          Effect.asVoid,
        ),
      start: () => start,
      getEvents: () => Stream.fromQueue(eventQueue),
      skipEvents: Effect.sync(() => {
        eventsSkipped = true;
      }),
      drainEvents,
      getModeState: Ref.get(modeStateRef),
      getConfigOptions: Ref.get(configOptionsRef),
      createSession: (activationOptions) =>
        start.pipe(
          Effect.flatMap((started) =>
            openSession(
              createSession(started.initializeResult, activationOptions),
              (response) => response.sessionId,
            ),
          ),
        ),
      loadSession: (sessionId, activationOptions) =>
        start.pipe(
          Effect.flatMap((started) => {
            const requestPayload = {
              sessionId,
              cwd: options.cwd,
              ...(options.additionalDirectories?.length
                ? { additionalDirectories: options.additionalDirectories }
                : {}),
              mcpServers: sessionMcpServers(started.initializeResult, activationOptions),
            } satisfies EffectAcpSchema.LoadSessionRequest;
            return openSession(
              runLoadSessionWithReplayIdle(requestPayload, started.initializeResult),
              () => sessionId,
              sessionId,
            );
          }),
        ),
      resumeSession: (sessionId, activationOptions) =>
        start.pipe(
          Effect.flatMap((started) => {
            const requestPayload = {
              sessionId,
              cwd: options.cwd,
              ...(options.additionalDirectories?.length
                ? { additionalDirectories: options.additionalDirectories }
                : {}),
              mcpServers: sessionMcpServers(started.initializeResult, activationOptions),
            } satisfies EffectAcpSchema.ResumeSessionRequest;
            return openSession(
              runLoggedRequest(
                "session/resume",
                requestPayload,
                acp.agent.resumeSession(requestPayload),
              ),
              () => sessionId,
              sessionId,
            );
          }),
        ),
      forkSession: (sessionId, activationOptions) =>
        start.pipe(
          Effect.flatMap((started) => {
            const requestPayload = {
              sessionId,
              cwd: options.cwd,
              ...(options.additionalDirectories?.length
                ? { additionalDirectories: options.additionalDirectories }
                : {}),
              mcpServers: sessionMcpServers(started.initializeResult, activationOptions),
            } satisfies EffectAcpSchema.ForkSessionRequest;
            return openSession(
              runLoggedRequest(
                "session/fork",
                requestPayload,
                acp.agent.forkSession(requestPayload),
              ),
              (response) => response.sessionId,
            );
          }),
        ),
      listSessions: (cursor) => {
        const requestPayload = {
          cwd: options.cwd,
          ...(cursor === undefined ? {} : { cursor }),
        } satisfies EffectAcpSchema.ListSessionsRequest;
        return initialize.pipe(
          Effect.filterOrFail(
            (initialized) => initialized.agentCapabilities?.sessionCapabilities?.list != null,
            () =>
              new EffectAcpErrors.AcpRequestError({
                code: -32601,
                errorMessage: "This agent has no list of its sessions.",
              }),
          ),
          Effect.andThen(
            runLoggedRequest(
              "session/list",
              requestPayload,
              acp.agent.listSessions(requestPayload),
            ),
          ),
        );
      },
      closeSession: (sessionId) =>
        start.pipe(
          Effect.flatMap((started) => {
            const requestPayload = {
              sessionId: sessionId ?? started.sessionId,
            } satisfies EffectAcpSchema.CloseSessionRequest;
            return runLoggedRequest(
              "session/close",
              requestPayload,
              acp.agent.closeSession(requestPayload),
            );
          }),
        ),
      deleteSession: (sessionId) =>
        initialize.pipe(
          Effect.filterOrFail(
            (initialized) => initialized.agentCapabilities?.sessionCapabilities?.delete != null,
            () =>
              new EffectAcpErrors.AcpRequestError({
                code: -32601,
                errorMessage: "This agent cannot delete its sessions.",
              }),
          ),
          Effect.andThen(
            runLoggedRequest(
              "session/delete",
              { sessionId },
              acp.agent.deleteSession({ sessionId }),
            ),
          ),
        ),
      listProviders: initialize.pipe(
        Effect.filterOrFail(
          (initialized) => initialized.agentCapabilities?.providers != null,
          () =>
            new EffectAcpErrors.AcpRequestError({
              code: -32601,
              errorMessage: "The settings of this agent cannot be changed from here.",
            }),
        ),
        Effect.andThen(runLoggedRequest("providers/list", {}, acp.agent.listProviders({}))),
      ),
      setProvider: (provider) =>
        initialize.pipe(
          Effect.filterOrFail(
            (initialized) => initialized.agentCapabilities?.providers != null,
            () =>
              new EffectAcpErrors.AcpRequestError({
                code: -32601,
                errorMessage: "The settings of this agent cannot be changed from here.",
              }),
          ),
          Effect.andThen(
            runLoggedRequest(
              "providers/set",
              {
                ...provider,
                ...(provider.headers === undefined
                  ? {}
                  : {
                      headers: Object.fromEntries(
                        Object.keys(provider.headers).map((name) => [name, "[redacted]"]),
                      ),
                    }),
              },
              acp.agent.setProvider(provider),
            ),
          ),
        ),
      disableProvider: (providerId) => {
        const request = { providerId } satisfies EffectAcpSchema.DisableProviderRequest;
        return initialize.pipe(
          Effect.filterOrFail(
            (initialized) => initialized.agentCapabilities?.providers != null,
            () =>
              new EffectAcpErrors.AcpRequestError({
                code: -32601,
                errorMessage: "The settings of this agent cannot be changed from here.",
              }),
          ),
          Effect.andThen(
            runLoggedRequest("providers/disable", request, acp.agent.disableProvider(request)),
          ),
        );
      },
      logout: initialize.pipe(
        Effect.filterOrFail(
          (initialized) => initialized.agentCapabilities?.auth?.logout != null,
          () =>
            new EffectAcpErrors.AcpRequestError({
              code: -32601,
              errorMessage: "This agent cannot be signed out from here. Use its own program.",
            }),
        ),
        Effect.andThen(runLoggedRequest("logout", {}, acp.agent.logout({}))),
      ),
      prompt: (payload, promptOptions?) =>
        promptSerializationSemaphore
          .withPermit(
            Effect.acquireUseRelease(
              promptDispatchSemaphore.withPermit(
                Effect.gen(function* () {
                  const started = yield* getStartedState;
                  yield* closeActiveAssistantSegment({ queue: eventQueue, assistantSegmentRef });
                  yield* Ref.set(assistantUpdatesOpenRef, true);
                  const requestPayload = {
                    sessionId: started.sessionId,
                    ...payload,
                  } satisfies EffectAcpSchema.PromptRequest;
                  const completed = yield* Deferred.make<void>();
                  const queued = yield* Deferred.make<void>();
                  const fiber = yield* runLoggedRequest(
                    "session/prompt",
                    requestPayload,
                    acp.agent
                      .prompt(requestPayload)
                      .pipe(
                        Effect.provideService(EffectAcpProtocol.AcpOutgoingQueued, queued),
                        Effect.ensuring(Deferred.succeed(queued, undefined)),
                      ),
                  ).pipe(Effect.forkIn(runtimeScope));
                  const active = { fiber, completed, queued } satisfies AcpActivePrompt;
                  promptGeneration++;
                  yield* Ref.set(activePromptRef, Option.some(active));
                  if (promptOptions?.dispatched) {
                    yield* Deferred.succeed(promptOptions.dispatched, undefined);
                  }
                  return active;
                }).pipe(notificationSemaphore.withPermit),
              ),
              (activePrompt) => {
                const settled = joinPrompt(activePrompt.fiber).pipe(
                  Effect.tap(() =>
                    closeActiveAssistantSegment({ queue: eventQueue, assistantSegmentRef }),
                  ),
                  Effect.map((response) => ({ _tag: "Settled" as const, response })),
                );
                return promptOptions?.released === undefined
                  ? settled
                  : Effect.raceFirst(
                      settled,
                      Deferred.await(promptOptions.released).pipe(
                        Effect.as({ _tag: "Released" as const, fiber: activePrompt.fiber }),
                      ),
                    );
              },
              (activePrompt, result) =>
                Effect.gen(function* () {
                  // A released prompt keeps running; only the next prompt may now go out.
                  if (Exit.isSuccess(result) && result.value._tag === "Released") {
                    yield* Ref.set(activePromptRef, Option.none());
                    yield* Deferred.succeed(activePrompt.completed, undefined);
                    return;
                  }
                  if (
                    options.cancelBehavior === "wait-for-prompt" &&
                    Exit.isFailure(result) &&
                    Cause.hasInterrupts(result.cause)
                  ) {
                    yield* retireRuntime(
                      new EffectAcpErrors.AcpTransportError({
                        method: "session/prompt",
                        detail: "The ACP prompt stopped before the agent confirmed completion.",
                        cause: undefined,
                      }),
                    );
                  }
                  yield* Fiber.interrupt(activePrompt.fiber).pipe(Effect.ignore);
                  yield* Ref.set(activePromptRef, Option.none());
                  yield* Deferred.succeed(activePrompt.completed, undefined);
                }),
            ),
          )
          .pipe(
            Effect.flatMap((outcome) =>
              outcome._tag === "Settled"
                ? Effect.succeed(outcome.response)
                : joinPrompt(outcome.fiber),
            ),
          ),
      // A cancel that waits for its prompt holds the dispatch permit, so a next prompt cannot reach
      // the agent ahead of it and take the cancel meant for the prompt before.
      cancel:
        options.cancelBehavior === "wait-for-prompt" || options.interruptPromptOnCancel === false
          ? promptDispatchSemaphore.withPermit(cancel)
          : cancel,
      ...(options.ownDetachedProcessGroup === true ? { terminateProcessGroup } : {}),
      // A session's mode is its `category: "mode"` config option. ACP v1 agents
      // that only advertise `modes` (gemini-cli) take `session/set_mode`
      // instead, which ACP v2 removed.
      setMode: (modeId) =>
        Effect.gen(function* () {
          const modeState = yield* Ref.get(modeStateRef);
          const modeConfigOption = (yield* Ref.get(configOptionsRef))?.find(
            (option) => option.category === "mode" && option.type === "select",
          );
          const setting = modeConfigOption?.id ?? "mode";
          const configMatches =
            modeConfigOption === undefined ||
            configOptionCurrentValueMatches(modeConfigOption, modeId);
          if (
            modeState?.currentModeId === modeId &&
            configMatches &&
            !unansweredChanges.has(setting)
          ) {
            return {} satisfies EffectAcpSchema.SetSessionModeResponse;
          }
          if (modeConfigOption === undefined && modeState !== undefined) {
            const started = yield* getStartedState;
            const payload = { sessionId: started.sessionId, modeId };
            yield* awaitingAnswer(
              setting,
              runLoggedRequest("session/set_mode", payload, acp.agent.setSessionMode(payload)),
            );
            yield* updateCurrentModeId(modeId);
            return {} satisfies EffectAcpSchema.SetSessionModeResponse;
          }
          const response = yield* setConfigOption(setting, modeId, {
            force: modeState !== undefined && modeState.currentModeId !== modeId,
          });
          // The agent answers with its config options, so the mode it reports
          // is the mode it runs in, even when it kept another one.
          const reported = parseSessionModeState({ configOptions: response.configOptions });
          if (reported === undefined) {
            yield* updateCurrentModeId(modeId);
          } else {
            yield* updateCurrentModeId(reported.currentModeId);
          }
          return {} satisfies EffectAcpSchema.SetSessionModeResponse;
        }),
      setSessionModel: (modelId, meta) =>
        getStartedState.pipe(
          Effect.flatMap((started) => {
            const payload = {
              sessionId: started.sessionId,
              modelId,
              ...(meta === undefined ? {} : { _meta: meta }),
            };
            return runLoggedRequest(
              "session/set_model",
              payload,
              acp.agent.setSessionModel(payload),
            );
          }),
        ),
      setConfigOption,
      setModel: (model) =>
        getStartedState.pipe(
          Effect.flatMap((started) => setConfigOption(started.modelConfigId ?? "model", model)),
          Effect.asVoid,
        ),

      awaitPromptQueued: Ref.get(activePromptRef).pipe(
        Effect.flatMap((active) =>
          Option.isSome(active) && !Deferred.isDoneUnsafe(active.value.queued)
            ? awaitPromptQueued(active.value)
            : Effect.void,
        ),
      ),
      request: (method, payload) =>
        ensureConnected.pipe(
          Effect.andThen(runLoggedRequest(method, payload, acp.raw.request(method, payload))),
        ),
      notify: (method, payload) =>
        ensureConnected.pipe(Effect.andThen(acp.raw.notify(method, payload))),
    } satisfies AcpSessionRuntime["Service"];
  });

export const layer = (
  options: AcpSessionRuntimeOptions,
): Layer.Layer<
  AcpSessionRuntime,
  EffectAcpErrors.AcpError,
  ChildProcessSpawner.ChildProcessSpawner | Crypto.Crypto
> => Layer.effect(AcpSessionRuntime, make(options));

function sessionConfigOptionsFromSetup(
  response:
    | {
        readonly configOptions?: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null;
      }
    | undefined,
): ReadonlyArray<EffectAcpSchema.SessionConfigOption> {
  return response?.configOptions ?? [];
}

function configOptionCurrentValueMatches(
  configOption: EffectAcpSchema.SessionConfigOption,
  value: string | boolean,
): boolean {
  const currentValue = configOption.currentValue;
  if (configOption.type === "boolean") {
    return currentValue === value;
  }
  if (typeof currentValue !== "string") {
    return false;
  }
  return currentValue.trim() === String(value).trim();
}

function isStartupMetadataUpdate(notification: EffectAcpSchema.SessionNotification): boolean {
  switch (notification.update.sessionUpdate) {
    case "current_mode_update":
    case "config_option_update":
    case "available_commands_update":
      return true;
    default:
      return false;
  }
}

const handleSessionUpdate = ({
  queue,
  modeStateRef,
  configOptionsRef,
  toolCallsRef,
  shownToolCallIds,
  assistantSegmentRef,
  assistantItemRuntimeId,
  params,
}: {
  readonly queue: Queue.Queue<AcpSessionRuntimeEvent>;
  readonly modeStateRef: Ref.Ref<AcpSessionModeState | undefined>;
  readonly configOptionsRef: Ref.Ref<ReadonlyArray<EffectAcpSchema.SessionConfigOption>>;
  readonly toolCallsRef: Ref.Ref<Map<string, AcpToolCallTrackedState>>;
  readonly shownToolCallIds: Set<string>;
  readonly assistantSegmentRef: Ref.Ref<AcpAssistantSegmentState>;
  readonly assistantItemRuntimeId: string;
  readonly params: EffectAcpSchema.SessionNotification;
}): Effect.Effect<void> =>
  Effect.gen(function* () {
    if (params.update.sessionUpdate === "config_option_update") {
      const configOptions = params.update.configOptions;
      yield* Ref.set(configOptionsRef, configOptions);
      yield* Ref.update(
        modeStateRef,
        (current) => parseSessionModeState({ configOptions }) ?? current,
      );
    }
    const parsed = parseSessionUpdateEvent(params);
    if (parsed.modeId) {
      yield* Ref.update(modeStateRef, (current) =>
        current === undefined ? current : updateModeState(current, parsed.modeId!),
      );
      yield* Ref.update(configOptionsRef, (current) =>
        withCurrentModeOption(current, parsed.modeId!.trim()),
      );
    }
    for (const event of parsed.events) {
      if (event._tag === "ToolCallUpdated") {
        const nowMs = yield* Clock.currentTimeMillis;
        const { merged, decision, active } = yield* Ref.modify(toolCallsRef, (current) => {
          const tracked = current.get(event.toolCall.toolCallId);
          const previous = tracked?.state;
          const nextToolCall = mergeToolCallState(previous, event.toolCall);
          const decision = decideToolCallUpdateEmission({
            previous,
            next: nextToolCall,
            lastEmittedDetailLength: tracked?.lastEmittedDetailLength,
            skippedSinceEmit: tracked?.skippedSinceEmit ?? 0,
            nowMs,
            lastEmittedAtMs: tracked?.lastEmittedAtMs,
          });
          const next = new Map(current);
          if (nextToolCall.status === "completed" || nextToolCall.status === "failed") {
            next.delete(nextToolCall.toolCallId);
          } else {
            next.set(nextToolCall.toolCallId, {
              state: nextToolCall,
              lastEmittedDetailLength: decision.emit
                ? toolCallProgressLength(nextToolCall)
                : tracked?.lastEmittedDetailLength,
              lastEmittedAtMs: decision.emit ? nowMs : tracked?.lastEmittedAtMs,
              skippedSinceEmit: decision.skippedSinceEmit,
            });
          }
          return [{ merged: nextToolCall, decision, active: tracked !== undefined }, next] as const;
        });
        if (!decision.emit) {
          continue;
        }
        // A new tool call is a boundary in the prose. Progress on a call that
        // is already shown, such as a background command finishing, is not.
        if (!shownToolCallIds.has(merged.toolCallId)) {
          shownToolCallIds.add(merged.toolCallId);
          // Only recent calls get late updates; keep a long session bounded.
          if (shownToolCallIds.size > MAX_SHOWN_TOOL_CALL_IDS) {
            shownToolCallIds.delete(shownToolCallIds.values().next().value!);
          }
          // A call still running is already on screen, even if it aged out.
          if (!active) yield* closeActiveAssistantSegment({ queue, assistantSegmentRef });
        }
        yield* Queue.offer(queue, {
          _tag: "ToolCallUpdated",
          toolCall: merged,
          rawPayload: event.rawPayload,
        });
        continue;
      }
      if (event._tag === "ContentDelta") {
        if (event.text.trim().length === 0) {
          const assistantSegmentState = yield* Ref.get(assistantSegmentRef);
          if (!assistantSegmentState.activeItemId) {
            continue;
          }
        }
        const itemId = yield* ensureActiveAssistantSegment({
          queue,
          assistantSegmentRef,
          sessionId: params.sessionId,
          assistantItemRuntimeId,
        });
        yield* Queue.offer(queue, {
          ...event,
          itemId,
        });
        continue;
      }
      yield* Queue.offer(queue, event);
    }
  });

function updateModeState(modeState: AcpSessionModeState, nextModeId: string): AcpSessionModeState {
  const normalized = nextModeId.trim();
  if (!normalized) {
    return modeState;
  }
  return modeState.availableModes.some((mode) => mode.id === normalized)
    ? {
        ...modeState,
        currentModeId: normalized,
      }
    : modeState;
}

/** An agent that leaves its mode by itself may say so without sending its options again. */
function withCurrentModeOption(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
  modeId: string,
): ReadonlyArray<EffectAcpSchema.SessionConfigOption> {
  const index = (() => {
    const categorized = configOptions.findIndex(
      (option) => option.category === "mode" && option.type === "select",
    );
    if (categorized !== -1) return categorized;
    return configOptions.findIndex(
      (option) =>
        option.type === "select" &&
        ["mode", "sessionmode"].includes(option.id.toLowerCase().replace(/[^a-z0-9]/g, "")),
    );
  })();
  const option = configOptions[index];
  return option?.type !== "select" ||
    option.currentValue === modeId ||
    !collectSessionConfigOptionValues(option).includes(modeId)
    ? configOptions
    : configOptions.with(index, { ...option, currentValue: modeId });
}

const assistantItemId = (sessionId: string, runtimeId: string, segmentIndex: number) =>
  `assistant:${sessionId}:runtime:${runtimeId}:segment:${segmentIndex}`;

const ensureActiveAssistantSegment = ({
  queue,
  assistantSegmentRef,
  sessionId,
  assistantItemRuntimeId,
}: {
  readonly queue: Queue.Queue<AcpSessionRuntimeEvent>;
  readonly assistantSegmentRef: Ref.Ref<AcpAssistantSegmentState>;
  readonly sessionId: string;
  readonly assistantItemRuntimeId: string;
}) =>
  Ref.modify<AcpAssistantSegmentState, EnsureActiveAssistantSegmentResult>(
    assistantSegmentRef,
    (current) => {
      if (current.activeItemId) {
        return [{ itemId: current.activeItemId }, current] as const;
      }
      const itemId = assistantItemId(sessionId, assistantItemRuntimeId, current.nextSegmentIndex);
      return [
        {
          itemId,
          startedEvent: {
            _tag: "AssistantItemStarted",
            itemId,
          } satisfies Extract<AcpParsedSessionEvent, { readonly _tag: "AssistantItemStarted" }>,
        },
        {
          nextSegmentIndex: current.nextSegmentIndex + 1,
          activeItemId: itemId,
        } satisfies AcpAssistantSegmentState,
      ] as const;
    },
  ).pipe(
    Effect.flatMap((result) =>
      result.startedEvent
        ? Queue.offer(queue, result.startedEvent).pipe(Effect.as(result.itemId))
        : Effect.succeed(result.itemId),
    ),
  );

const closeActiveAssistantSegment = ({
  queue,
  assistantSegmentRef,
}: {
  readonly queue: Queue.Queue<AcpSessionRuntimeEvent>;
  readonly assistantSegmentRef: Ref.Ref<AcpAssistantSegmentState>;
}) =>
  Ref.modify(assistantSegmentRef, (current) => {
    if (!current.activeItemId) {
      return [undefined, current] as const;
    }
    return [
      {
        _tag: "AssistantItemCompleted",
        itemId: current.activeItemId,
      } satisfies AcpParsedSessionEvent,
      {
        nextSegmentIndex: current.nextSegmentIndex,
      } satisfies AcpAssistantSegmentState,
    ] as const;
  }).pipe(Effect.flatMap((event) => (event ? Queue.offer(queue, event) : Effect.void)));
