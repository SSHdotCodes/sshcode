// @effect-diagnostics nodeBuiltinImport:off -- One short look at the computer's own tools.
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  MonitorError,
  OrchestratorMcpFailure,
  type MonitorListResult,
  type MonitorStopAnswer,
  type MonitorStartInput,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { monitorBufferingProblem } from "../monitors/monitorCommandBuffering.ts";
import * as MonitorService from "../monitors/MonitorService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import { compactAge } from "./compactAge.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { makeRepeatChecks, unchangedNotice } from "./repeatChecks.ts";
import { assertFullAccess, assertLiveCaller, readCaller, unavailable } from "./threadAccess.ts";

export class MonitorMcpService extends Context.Service<
  MonitorMcpService,
  {
    readonly start: (
      scope: McpInvocationContext.McpInvocationScope,
      input: MonitorStartInput,
    ) => Effect.Effect<
      {
        readonly monitorId: string;
        readonly logPath?: string;
        readonly wakePolicy: string;
        readonly warning?: string;
      },
      OrchestratorMcpFailure
    >;
    readonly stop: (
      scope: McpInvocationContext.McpInvocationScope,
      monitorId: string,
    ) => Effect.Effect<typeof MonitorStopAnswer.Type, OrchestratorMcpFailure>;
    readonly list: (
      scope: McpInvocationContext.McpInvocationScope,
      includeOutput: boolean,
    ) => Effect.Effect<typeof MonitorListResult.Type, OrchestratorMcpFailure>;
  }
>()("t3/mcp/MonitorMcpService") {}

const monitorFailure = (error: MonitorError) =>
  new OrchestratorMcpFailure({
    code: error.reason === "spawn" ? "orchestration_error" : "invalid_request",
    message: error.message,
  });

/**
 * `(?i)` before a pattern is how most languages ignore case; JavaScript wants a group. `/error/i`
 * is how it writes one in code: read as text it would wait for the slashes and never wake. Flags
 * tell it from a path; of the rest only `i`, `m` and `s` change what one line matches.
 */
const readWakePattern = (pattern: string) => {
  const literal = /^\/(.+)\/([dgimsuvy]+)$/s.exec(pattern);
  const flags = [...new Set(literal?.[2])].filter((flag) => "ims".includes(flag)).join("");
  const source = pattern.startsWith("(?i)")
    ? `(?i:${pattern.slice(4)})`
    : literal
      ? flags === ""
        ? literal[1]!
        : `(?${flags}:${literal[1]})`
      : pattern;
  return Effect.try({
    try: () => {
      void new RegExp(source);
      return source;
    },
    catch: (cause) =>
      new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `wakeOn is not a valid JavaScript regex: ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
  });
};

const hasRustCoreutils = Effect.tryPromise(() =>
  NodeUtil.promisify(NodeChildProcess.execFile)("cut", ["--version"], { timeout: 5_000 }),
).pipe(
  Effect.map(({ stdout }) => stdout.includes("uutils")),
  Effect.orElseSucceed(() => false),
);

const make = Effect.gen(function* () {
  const monitors = yield* MonitorService.MonitorService;
  const projects = yield* ProjectService.ProjectService;
  const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const threads = yield* ThreadManagementService.ThreadManagementService;

  const withCaller = <A>(
    scope: McpInvocationContext.McpInvocationScope,
    operation: "monitor_start" | "monitor_stop" | "monitor_list",
    run: (
      thread: NonNullable<import("./threadAccess.ts").Caller["caller"]>,
    ) => Effect.Effect<A, OrchestratorMcpFailure>,
  ) =>
    Effect.gen(function* () {
      const threadScope = yield* McpInvocationContext.requireThreadScope(scope, operation);
      const checked = Effect.gen(function* () {
        const caller = yield* readCaller();
        yield* assertLiveCaller(caller);
        if (operation === "monitor_start")
          yield* assertFullAccess(
            caller,
            "Starting shell monitors requires a full-access/default thread.",
          );
        return yield* run(caller.caller!);
      }).pipe(
        Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      );
      // Only a start must not cross a Stop of the chat. A stop can wait ten seconds for a job to
      // save its work: under this lock the user's messages and every other stop would wait too.
      return yield* operation === "monitor_start"
        ? executor.withLock(threadScope.thread.threadId, checked)
        : checked;
    });

  const repeatListChecks = makeRepeatChecks();
  const rustCoreutils = yield* Effect.cached(hasRustCoreutils);

  return MonitorMcpService.of({
    start: (scope, input) =>
      withCaller(scope, "monitor_start", (thread) =>
        Effect.gen(function* () {
          const project = yield* projects
            .getById(thread.projectId)
            .pipe(Effect.mapError(unavailable));
          const cwd =
            thread.worktreePath ??
            (project._tag === "Some" ? project.value.workspaceRoot : undefined);
          if (cwd === undefined) return yield* unavailable();
          const { restartable, silenceMs, ...options } = input;
          // A durable job outlives restarts by itself and has no silence timer.
          const ignored = input.durable
            ? [restartable && "restartable", silenceMs !== undefined && "silenceMs"].filter(Boolean)
            : [];
          const { ended, untracked, ...started } = yield* monitors
            .start({
              ...(input.durable ? options : input),
              ...(typeof input.wakeOn === "string"
                ? { wakeOn: yield* readWakePattern(input.wakeOn) }
                : {}),
              threadId: thread.id,
              cwd,
              requestNamespace: scope.requestNamespace,
            })
            .pipe(Effect.mapError(monitorFailure));
          if (untracked)
            return {
              ...started,
              wakePolicy: "None",
              warning:
                "Nothing was started: this clientRequestId was used before. Check the earlier result or logPath. To run it again, use a new clientRequestId.",
            };
          if (ended === true)
            return {
              ...started,
              wakePolicy: "None",
              warning:
                "Nothing was started: the monitor with this clientRequestId has ended. Use a new clientRequestId to run it again.",
            };
          // Shell is too flexible to refuse on a guess: start it and say why it may stay silent.
          const warning =
            [
              ignored.length > 0 ? `Durable monitors ignore ${ignored.join(" and ")}.` : undefined,
              input.command.includes("|")
                ? monitorBufferingProblem(input.command, { rustCoreutils: yield* rustCoreutils })
                : undefined,
            ]
              .filter(Boolean)
              .join(" ") || undefined;
          const wakePolicy =
            typeof input.wakeOn === "string"
              ? "Matches + exit"
              : input.wakeOn === false || input.durable === true
                ? "Exit only"
                : "Throttled output + exit";
          return { ...started, wakePolicy, ...(warning === undefined ? {} : { warning }) };
        }),
      ),
    stop: (scope, monitorId) =>
      withCaller(scope, "monitor_stop", (thread) =>
        Effect.gen(function* () {
          const stopped = yield* monitors
            .stop(thread.id, monitorId)
            .pipe(Effect.mapError(monitorFailure));
          if (stopped) return { stopped };
          // Ended before, or an id that never was: only the list tells them apart.
          const running = (yield* monitors.list(thread.id)).map(
            (monitor) => `${monitor.monitorId} (${monitor.description})`,
          );
          return running.length === 0 ? { stopped } : { stopped, running };
        }),
      ),
    list: (scope, includeOutput) =>
      withCaller(scope, "monitor_list", (thread) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const listed = (yield* monitors.list(thread.id)).map(
            ({
              threadId: _threadId,
              adoptedFrom: _adoptedFrom,
              output,
              startedAt,
              timeoutMs,
              persistent,
              restartable,
              silenceMs,
              ...monitor
            }) => ({
              ...monitor,
              age: compactAge(now - startedAt),
              ...(timeoutMs === null ? {} : { timeoutMs }),
              ...(persistent ? { persistent } : {}),
              ...(restartable ? { restartable } : {}),
              ...(silenceMs == null ? {} : { silenceMs }),
              ...(includeOutput && output !== undefined ? { output } : {}),
            }),
          );
          if (includeOutput || listed.length === 0) return { monitors: listed };
          const since = repeatListChecks(
            thread.id,
            listed.map((monitor) => `${monitor.monitorId}:${monitor.state ?? "running"}`).join(","),
            now,
          );
          return since === undefined
            ? { monitors: listed }
            : {
                monitors: listed,
                notice: unchangedNotice(since, "Monitor exit (or output selected by its policy)"),
              };
        }),
      ),
  });
});

export const layer = Layer.effect(MonitorMcpService, make);
