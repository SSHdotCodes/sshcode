import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

/**
 * Isolates long-lived agent and terminal processes from the server on Linux.
 *
 * Each wrapped command runs with a high `oom_score_adj`, so the kernel OOM
 * killer picks it before the server. Under a systemd user manager it also runs
 * in its own transient scope for CPU weighting and targeted cleanup. Scopes
 * can share the server's agent memory group and its aggregate limit.
 *
 * On macOS agents (not terminals) start slightly less urgent instead, so their
 * work waits for the window and the server.
 *
 * The server provides the real implementation. The default leaves commands
 * unchanged, which is also the behavior on Windows and in tests.
 */
export interface AgentScopeShape {
  /** Whether providers should use this server's scopes instead of a private cgroup lease. */
  readonly sharesAgentMemory?: Effect.Effect<boolean>;
  /**
   * Wraps the command that starts an agent or terminal. `name` labels the
   * scope unit, for example "claude" or "terminal". `env` is the environment
   * the command will run with, used to resolve it on PATH. A command that does
   * not resolve stays unwrapped, so a missing binary still fails at spawn.
   */
  readonly wrap: (input: {
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly name: string;
    readonly threadId?: string | undefined;
    readonly env?: NodeJS.ProcessEnv | undefined;
    /**
     * Set for terminals and durable jobs, so a job the user detached (tmux,
     * nohup) or an agent's long job outlives a server restart. Agents leave it
     * unset: the next server stops agents a killed server left running before
     * it resumes their sessions.
     */
    readonly survivesRestart?: boolean | undefined;
  }) => Effect.Effect<AgentScopeCommand>;
  /**
   * Whether the latest agent scope of this thread was killed because the
   * machine or the agents slice ran out of memory. The answer holds until the
   * thread launches its next agent, so a retried failure reads the same.
   */
  readonly oomKilled: (threadId: string) => Effect.Effect<boolean>;
  /**
   * Reaps processes left after the owning agent exits, including setsid
   * descendants outside its process group. Pass true only for an unexpected
   * SIGKILL of the agent itself. An intentional stop cannot establish an OOM.
   */
  readonly stop: (unit: string, exitedBySigkill?: boolean) => Effect.Effect<void>;
  /**
   * Kills everything still in the scope and waits until it is empty, for a Stop that must not
   * leave a detached child working on. False when something could not be killed in time.
   */
  readonly end?: (unit: string) => Effect.Effect<boolean>;
  /**
   * Forgets the thread's scope. The session manager calls it before it opens
   * a provider session, so a scope only answers for the session that launched
   * it, even when the next session runs without one (Cursor, OpenCode).
   */
  readonly clear: (threadId: string) => Effect.Effect<void>;
  /**
   * Whether the chat's agent scope still has live processes other than the
   * agent itself (such as a detached `nohup` server or background job).
   * Fails closed (`true`) when the scope cannot be inspected safely.
   */
  readonly hasExtraLiveProcesses?: (threadId: string) => Effect.Effect<boolean>;
  /** Remember stops until this session closes, including while it hands over its programs. */
  readonly trackSession?: (
    threadId: string,
    instanceId: string,
  ) => Effect.Effect<void, never, Scope.Scope>;
  /**
   * Called right before an idle agent closes. Records the programs it left running, such as a dev
   * server, so they go on without it (`goesOn`) and stay with the chat until `endLeft`.
   */
  readonly handOver?: (input: {
    readonly unit: string;
    readonly threadId: string;
    readonly instanceId: string;
    /** Epoch ms. An agent whose chat was stopped or ended since leaves nothing (`endLeft`). */
    readonly turnBeganAt: number;
  }) => Effect.Effect<void>;
  /** Whether a closing agent's scope holds programs that go on without it. */
  readonly goesOn?: (unit: string) => Effect.Effect<boolean>;
  /** The chats whose idle agents left something running. */
  readonly left?: Effect.Effect<ReadonlyArray<{ readonly threadId: string }>>;
  /** Ends what idle agents of a chat, or of accounts, left running. */
  readonly endLeft?: (
    owner: { readonly threadId: string } | { readonly instanceIds: ReadonlyArray<string> },
  ) => Effect.Effect<void>;
}

/** Effect's Node spawner represents a signal exit as a PlatformError with this native cause. */
export function agentExitWasSigkill(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.cause instanceof Error &&
    error.cause.message === "Process interrupted due to receipt of signal: 'SIGKILL'"
  );
}

export interface AgentScopeCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  /** The systemd scope the command runs in, for `stop`. */
  readonly unit?: string | undefined;
}

export const AgentScope = Context.Reference<AgentScopeShape>("@t3tools/shared/AgentScope", {
  defaultValue: () => ({
    wrap: ({ command, args }) => Effect.succeed({ command, args }),
    oomKilled: () => Effect.succeed(false),
    stop: () => Effect.void,
    clear: () => Effect.void,
  }),
});

/**
 * The thread an ACP runtime is spawned for. ACP runtimes are shared by several
 * provider flavors and do not take a thread id, so the ACP adapter provides it.
 */
export const AgentScopeThreadId = Context.Reference<string | undefined>(
  "@t3tools/shared/AgentScope/ThreadId",
  { defaultValue: () => undefined },
);

/**
 * Agents get this `oom_score_adj` so the kernel kills them before the server.
 * An unprivileged process may raise its own score, never lower it.
 */
export const AGENT_OOM_SCORE_ADJ = 800;

/** Shell line that raises the score of the current process, ignoring failure. */
export const RAISE_OOM_SCORE_LINE = `{ echo ${AGENT_OOM_SCORE_ADJ} >/proc/self/oom_score_adj; } 2>/dev/null`;

const LAUNCH_SCRIPT = [RAISE_OOM_SCORE_LINE, 'exec "$@"'].join("\n");

// systemd-run needs XDG_RUNTIME_DIR to reach the user manager. Fill it in when
// the agent environment does not carry it; it is the same user either way.
const SCOPED_LAUNCH_SCRIPT = [
  RAISE_OOM_SCORE_LINE,
  ': "${XDG_RUNTIME_DIR:=$1}"',
  "export XDG_RUNTIME_DIR",
  "shift",
  'exec "$@"',
].join("\n");

export interface AgentSystemdScope {
  readonly systemdRun: string;
  readonly slice: string;
  readonly unit: string;
  readonly runtimeDir: string;
  /** Extra `systemd-run` options, such as `--property=OOMPolicy=continue`. */
  readonly options: ReadonlyArray<string>;
}

/**
 * Builds the Linux launch for an agent command. Every step `exec`s, so the
 * spawned PID, stdio, and signals all belong to the agent itself.
 * `systemd-run --scope` registers its own PID as the scope and then runs the
 * command, so the agent and all of its children start inside the scope.
 */
export function agentScopeCommand(input: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly scope?: AgentSystemdScope | undefined;
  readonly shell?: string | undefined;
}): AgentScopeCommand {
  const { command, args, scope, shell = "/bin/sh" } = input;
  if (scope === undefined) {
    return { command: shell, args: ["-c", LAUNCH_SCRIPT, "t3-agent", command, ...args] };
  }
  return {
    command: shell,
    args: [
      "-c",
      SCOPED_LAUNCH_SCRIPT,
      "t3-agent",
      scope.runtimeDir,
      scope.systemdRun,
      "--user",
      "--scope",
      "--quiet",
      `--slice=${scope.slice}`,
      `--unit=${scope.unit}`,
      ...scope.options,
      "--",
      command,
      ...args,
    ],
  };
}
