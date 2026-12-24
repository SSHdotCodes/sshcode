import {
  type OrchestratorMcpMergeTaskInput,
  type OrchestratorMcpMergeTaskResult,
  OrchestratorMcpFailure,
  type ProjectId,
  T3_PROJECT_FILE_NAME,
  type ThreadId,
  isTerminalRunStatus,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { formatDuration } from "@t3tools/shared/orchestrationTiming";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import type { ProjectionRecordFilter } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as AnswerSoon from "../utils/answerSoon.ts";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";
import { type McpInvocationScope, requireThreadScope } from "./McpInvocationContext.ts";
import type { DelegateTaskDetails } from "./delegateTaskDetails.ts";

const CHECK_TIMEOUT = "30 minutes";
const OUTPUT_TAIL_BYTES = 4096;
const MERGE_WORKTREE_PREFIX = ".merge-task-";
const GIT_HOOKS_OFF = ["-c", "core.hooksPath=/dev/null"] as const;

const withNothingChanged = (message: string) =>
  message.endsWith("Nothing changed.") ? message : `${message} Nothing changed.`;

const failure = (code: OrchestratorMcpFailure["code"], message: string) =>
  new OrchestratorMcpFailure({ code, message: withNothingChanged(message) });

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const textResult = (text: string): OrchestratorMcpMergeTaskResult => ({ text });

const commandText = (stdout: string, stderr: string) =>
  [stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join("\n");

const quotePosix = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

// eslint-disable-next-line no-control-regex -- File names may contain literal control characters.
const controlCharacters = /[\x00-\x1f\x7f-\x9f]/g;
const displayPath = (value: string) => value.replace(controlCharacters, "?");
const displayPaths = (values: ReadonlyArray<string>) => values.slice(0, 10).map(displayPath);

export class MergeTaskMcpService extends Context.Service<
  MergeTaskMcpService,
  {
    readonly merge: (
      scope: McpInvocationScope,
      input: OrchestratorMcpMergeTaskInput,
      task: DelegateTaskDetails,
    ) => Effect.Effect<OrchestratorMcpMergeTaskResult, OrchestratorMcpFailure>;
  }
>()("t3/mcp/MergeTaskMcpService") {}

interface MergeRepositoryInput {
  readonly taskId: string;
  readonly taskBranch: string;
  readonly taskWorktreePath: string;
  readonly repositoryCwd: string;
  readonly projectRoot: string;
  readonly baseBranch: string;
  readonly message?: string | undefined;
  readonly childThreadId: ThreadId;
  readonly projectId: ProjectId;
}

interface GitRunResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number | null;
}

const make = Effect.gen(function* () {
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const platform = yield* HostProcess.Platform;
  const hostEnv = yield* HostProcess.Environment;
  const mergeLocks = yield* KeyedLock.make<string>("mergeTask.repository.wait");
  /** What each merge under way is doing, for the calls that wait for it. */
  const doing = new Map<string, string>();
  const mergeSoon = yield* AnswerSoon.make<OrchestratorMcpMergeTaskResult, OrchestratorMcpFailure>({
    keep: () => true,
    keepFor: "30 minutes",
  });

  const orchestrationError = (operation: string, error: unknown) =>
    failure("orchestration_error", `Unable to ${operation}: ${messageOf(error)}`);

  const scrubbedEnvironment = (projectRoot: string, worktreePath: string) => {
    const host = Object.fromEntries(
      Object.entries(hostEnv).filter(
        ([key]) =>
          key === "PATH" ||
          key === "HOME" ||
          key === "TMPDIR" ||
          key === "SHELL" ||
          key === "USER" ||
          key === "LANG" ||
          key.startsWith("LC_"),
      ),
    );
    return {
      ...host,
      T3CODE_PROJECT_ROOT: projectRoot,
      T3CODE_WORKTREE_PATH: worktreePath,
      T3CODE_SUBAGENT_WORKTREE: "1",
      COLORTERM: "",
      NO_COLOR: "1",
      FORCE_COLOR: "0",
    } satisfies NodeJS.ProcessEnv;
  };

  const runGit = (
    cwd: string,
    args: ReadonlyArray<string>,
    options: {
      readonly timeout?: ProcessRunner.ProcessRunInput["timeout"];
      readonly projectRoot?: string;
      readonly worktreePath?: string;
    } = {},
  ) =>
    processRunner
      .run({
        command: "git",
        args: [...GIT_HOOKS_OFF, ...args],
        cwd,
        timeout: options.timeout ?? "60 seconds",
        maxOutputBytes: 1024 * 1024,
        outputMode: "error",
        env: {
          ...scrubbedEnvironment(options.projectRoot ?? cwd, options.worktreePath ?? cwd),
          GIT_TERMINAL_PROMPT: "0",
          GCM_INTERACTIVE: "never",
          GIT_EDITOR: "true",
          GIT_OPTIONAL_LOCKS: "0",
        },
        extendEnv: false,
      })
      .pipe(
        Effect.map((result): GitRunResult => ({
          stdout: result.stdout,
          stderr: result.stderr,
          code: result.code === null ? null : Number(result.code),
        })),
        Effect.mapError((error) => orchestrationError(`run git ${args[0] ?? ""}`, error)),
      );

  const gitStdout = (cwd: string, args: ReadonlyArray<string>) =>
    runGit(cwd, args).pipe(
      Effect.flatMap((result) =>
        result.code === 0
          ? Effect.succeed(result.stdout.trim())
          : Effect.fail(
              failure(
                "orchestration_error",
                `git ${args.join(" ")} failed: ${commandText(result.stdout, result.stderr)}`,
              ),
            ),
      ),
    );

  const appendCapped = (left: Uint8Array, right: Uint8Array) => {
    const joined = new Uint8Array(left.length + right.length);
    joined.set(left);
    joined.set(right, left.length);
    return joined.length <= OUTPUT_TAIL_BYTES
      ? joined
      : joined.slice(joined.length - OUTPUT_TAIL_BYTES);
  };

  const runMergeCheck = (command: string, cwd: string, projectRoot: string) => {
    // O5 routes this through the heavy queue when it lands; keep the call in one place.
    const shell = platform === "win32" ? "powershell.exe" : hostEnv.SHELL || "/bin/sh";
    const args = platform === "win32" ? ["-NoProfile", "-Command", command] : ["-c", command];
    let outputBytes = new Uint8Array(0);
    const append = (chunk: Uint8Array) => {
      outputBytes = appendCapped(outputBytes, chunk);
    };
    return processRunner
      .run({
        command: shell,
        args,
        cwd,
        timeout: CHECK_TIMEOUT,
        timeoutBehavior: "timedOutResult",
        forceKillAfter: "10 seconds",
        onStdoutChunk: append,
        onStderrChunk: append,
        maxOutputBytes: 1,
        outputMode: "truncate",
        env: scrubbedEnvironment(projectRoot, cwd),
        extendEnv: false,
      })
      .pipe(
        Effect.map((result) => ({
          ...result,
          output: new TextDecoder().decode(outputBytes),
        })),
      );
  };

  const checkFailureText = (
    label: string,
    result: { readonly timedOut: boolean; readonly code: number | null; readonly output: string },
  ) => {
    const suffix = result.timedOut
      ? "timed out after 30 minutes"
      : `exited ${result.code ?? "without a code"}`;
    const output = result.output.trimEnd();
    return output.length > 0
      ? `Check failed: ${label}\n${output}\n${suffix}. Nothing changed.`
      : `Check failed: ${label}\n${suffix}. Nothing changed.`;
  };

  const parseStatusPathsZ = (output: string) =>
    output
      .split("\0")
      .filter((entry) => entry.length >= 3)
      .map((entry) => entry.slice(3));

  const validateTaskWorktree = (input: MergeRepositoryInput, taskCommit: string) =>
    Effect.gen(function* () {
      // A finished task's checkout goes after a few idle days, once its branch has all of its work.
      if (
        !(yield* fileSystem.exists(input.taskWorktreePath).pipe(Effect.orElseSucceed(() => true)))
      )
        return;
      const status = yield* runGit(input.taskWorktreePath, [
        "status",
        "--porcelain=v1",
        "-z",
        "--no-renames",
        "--untracked-files=normal",
      ]);
      if (status.code !== 0) {
        return yield* failure(
          "invalid_request",
          `The task's worktree could not be read. Nothing changed.`,
        );
      }
      if (status.stdout.length === 0) {
        const head = yield* gitStdout(input.taskWorktreePath, ["rev-parse", "--verify", "HEAD"]);
        if (head === taskCommit) return;
        const included = yield* runGit(input.repositoryCwd, [
          "merge-base",
          "--is-ancestor",
          head,
          taskCommit,
        ]);
        if (included.code === 0) return;
        return yield* failure(
          "invalid_request",
          `The task branch ${input.taskBranch} lacks worktree HEAD ${head}. Keep the commit with git -C ${quotePosix(input.taskWorktreePath)} branch keep-${head.slice(0, 12)} ${head}, then integrate it into the task branch before retrying.`,
        );
      }
      const files = displayPaths(parseStatusPathsZ(status.stdout));
      return yield* failure(
        "invalid_request",
        `The task's worktree has uncommitted changes:\n${files.join("\n")}\nNothing changed.`,
      );
    }).pipe(
      // A clean-up may have the folder moved away for a last look, and can still put it back.
      (check) => withWorkspaceLease(path.resolve(input.taskWorktreePath), check, "shared"),
    );

  const readTaskRuns = (childThreadId: ThreadId, filter?: ProjectionRecordFilter) =>
    threadManagement
      .getThreadRecords(childThreadId, ["runs"], filter)
      .pipe(Effect.mapError((error) => orchestrationError("read the task thread", error)));

  const taskCurrentlyFinished = (childThreadId: ThreadId) =>
    readTaskRuns(childThreadId, { activeRunsOnly: true }).pipe(
      // With no run left to end, the last one has ended. Otherwise ask which run is the last.
      Effect.flatMap((child) =>
        child.runs.length === 0 ? Effect.succeed(child) : readTaskRuns(childThreadId),
      ),
      Effect.map((child) => {
        const thread = child.thread as {
          readonly activeRunId?: unknown;
          readonly latestRunId?: unknown;
        };
        if (thread.activeRunId !== null && thread.activeRunId !== undefined) return false;
        const latest = child.runs.find((run) => run.id === thread.latestRunId) ?? child.runs.at(-1);
        const status = (latest as { readonly status?: unknown } | undefined)?.status;
        return typeof status !== "string" || isTerminalRunStatus(status as never);
      }),
    );

  const assertTaskCurrentlyFinished = (childThreadId: ThreadId) =>
    taskCurrentlyFinished(childThreadId).pipe(
      Effect.flatMap((finished) =>
        finished
          ? Effect.void
          : Effect.fail(failure("invalid_request", "The task is still running.")),
      ),
    );

  const assertFullAccess = (threadId: ThreadId) =>
    threadManagement.getThreadShell(threadId).pipe(
      Effect.mapError((error) => orchestrationError("read the calling thread", error)),
      Effect.flatMap((shell) => {
        if (shell === null) {
          return Effect.fail(failure("thread_not_found", "The calling thread was not found."));
        }
        return shell.runtimeMode === "full-access" && shell.interactionMode === "default"
          ? Effect.void
          : Effect.fail(
              failure(
                "capability_denied",
                "merge_task needs a live full-access/default calling thread.",
              ),
            );
      }),
    );

  const resolveRef = (cwd: string, ref: string, missingMessage: string) =>
    gitStdout(cwd, ["rev-parse", "--verify", `${ref}^{commit}`]).pipe(
      Effect.mapError(() => failure("invalid_request", missingMessage)),
    );

  const parseWorktreeList = (output: string) =>
    output
      .split(/\n\n+/)
      .map((block) => {
        const worktree = block.match(/^worktree (.+)$/m)?.[1];
        const branch = block.match(/^branch refs\/heads\/(.+)$/m)?.[1];
        const prunable = /^prunable(?:\s|$)/m.test(block);
        return worktree === undefined ? null : { path: worktree, branch, prunable };
      })
      .filter((entry) => entry !== null);

  const baseCheckoutFor = (cwd: string, baseBranch: string) =>
    runGit(cwd, ["worktree", "list", "--porcelain"]).pipe(
      Effect.map((result) =>
        result.code === 0
          ? parseWorktreeList(result.stdout).find(
              (entry) => entry.branch === baseBranch && !entry.prunable,
            )?.path
          : undefined,
      ),
    );

  const refFragment = (value: string) =>
    value.replace(
      // eslint-disable-next-line no-control-regex -- Git refs forbid ASCII control characters in task ids.
      /[%\x00-\x20~^:?*[\\]/gu,
      (char) => `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`,
    );

  const validateMerge = (input: MergeRepositoryInput, report: (step: string) => void) =>
    Effect.gen(function* () {
      const taskCommit = yield* resolveRef(
        input.repositoryCwd,
        `refs/heads/${input.taskBranch}`,
        `Branch ${input.taskBranch} does not exist.`,
      );
      yield* validateTaskWorktree(input, taskCommit);
      const baseCommit = yield* resolveRef(
        input.repositoryCwd,
        `refs/heads/${input.baseBranch}`,
        `Branch ${input.baseBranch} does not exist.`,
      );
      yield* fileSystem
        .makeDirectory(config.worktreesDir, { recursive: true })
        .pipe(
          Effect.mapError((error) =>
            orchestrationError("create the merge worktree directory", error),
          ),
        );
      const mergePath = yield* fileSystem
        .makeTempDirectory({ directory: config.worktreesDir, prefix: MERGE_WORKTREE_PREFIX })
        .pipe(
          Effect.mapError((error) =>
            orchestrationError("create the temporary merge directory", error),
          ),
        );
      let registered = false;
      const cleanup = Effect.suspend(() =>
        Effect.gen(function* () {
          if (registered) {
            yield* runGit(input.repositoryCwd, ["worktree", "remove", "--force", mergePath], {
              projectRoot: input.projectRoot,
              worktreePath: mergePath,
            }).pipe(Effect.ignore);
          }
          if (yield* fileSystem.exists(mergePath).pipe(Effect.orElseSucceed(() => false))) {
            yield* fileSystem.remove(mergePath, { recursive: true }).pipe(Effect.ignore);
          }
          if (registered) {
            yield* runGit(input.repositoryCwd, ["worktree", "prune"], {
              projectRoot: input.projectRoot,
              worktreePath: mergePath,
            }).pipe(Effect.ignore);
          }
        }),
      );
      return yield* Effect.gen(function* () {
        const added = yield* runGit(
          input.repositoryCwd,
          ["worktree", "add", "--detach", mergePath, baseCommit],
          { projectRoot: input.projectRoot, worktreePath: mergePath },
        );
        if (added.code !== 0) {
          return yield* failure(
            "orchestration_error",
            `Unable to create the temporary merge worktree: ${commandText(added.stdout, added.stderr)}`,
          );
        }
        registered = true;
        const message = input.message?.trim() || `Merge task ${input.taskId}`;
        const merged = yield* runGit(mergePath, ["merge", "--no-ff", "-m", message, taskCommit], {
          timeout: "5 minutes",
          projectRoot: input.projectRoot,
          worktreePath: mergePath,
        });
        if (merged.code !== 0) {
          const conflicts = yield* runGit(
            mergePath,
            ["diff", "--name-only", "--diff-filter=U", "-z"],
            { projectRoot: input.projectRoot, worktreePath: mergePath },
          );
          const files = displayPaths(conflicts.stdout.split("\0").filter(Boolean));
          if (files.length > 0) {
            return textResult(
              files.length === 1
                ? `Merge conflict in: ${files[0]}. Nothing changed.`
                : `Merge conflict in:\n${files.join("\n")}\nNothing changed.`,
            );
          }
          return textResult(
            `Merge failed.\n${commandText(merged.stdout, merged.stderr)}\nNothing changed.`,
          );
        }
        const mergeCommit = yield* gitStdout(mergePath, ["rev-parse", "HEAD"]);
        const projectFileResult = yield* runGit(input.repositoryCwd, [
          "show",
          `${baseCommit}:${T3_PROJECT_FILE_NAME}`,
        ]);
        const projectFile =
          projectFileResult.code === 0 ? parseT3ProjectFile(projectFileResult.stdout) : null;
        if (projectFileResult.code === 0 && projectFile === null) {
          return textResult("Check failed: t3.json is invalid. Nothing changed.");
        }
        const mergeChecks = projectFile?.mergeChecks ?? [];
        if (mergeChecks.length > 0) {
          const setup = projectFile?.scripts?.find((script) => script.runOnWorktreeCreate === true);
          if (setup !== undefined) {
            report("project setup");
            const result = yield* runMergeCheck(setup.command, mergePath, input.projectRoot).pipe(
              Effect.mapError((error) => orchestrationError("run project setup", error)),
            );
            if (result.timedOut || result.code !== 0) {
              return textResult(checkFailureText("project setup", result));
            }
          }
          for (const command of mergeChecks) {
            report(command);
            const result = yield* runMergeCheck(command, mergePath, input.projectRoot).pipe(
              Effect.mapError((error) => orchestrationError("run a merge check", error)),
            );
            if (result.timedOut || result.code !== 0) {
              return textResult(checkFailureText(command, result));
            }
          }
        }

        if (!(yield* taskCurrentlyFinished(input.childThreadId))) {
          return textResult(
            "The task changed while checks ran. Nothing changed; call merge_task again.",
          );
        }
        const taskCommitAfter = yield* gitStdout(input.repositoryCwd, [
          "rev-parse",
          "--verify",
          `refs/heads/${input.taskBranch}^{commit}`,
        ]).pipe(Effect.catch(() => Effect.succeed("")));
        if (taskCommitAfter !== taskCommit) {
          return textResult(
            "The task changed while checks ran. Nothing changed; call merge_task again.",
          );
        }
        const baseCommitAfter = yield* gitStdout(input.repositoryCwd, [
          "rev-parse",
          "--verify",
          `refs/heads/${input.baseBranch}^{commit}`,
        ]).pipe(Effect.catch(() => Effect.succeed("")));
        if (baseCommitAfter !== baseCommit) {
          return textResult("The base moved. Nothing changed; call merge_task again.");
        }

        yield* validateTaskWorktree(input, taskCommit);
        const mergeRef = `refs/t3/merge-task/${refFragment(input.taskId)}`;
        const written = yield* runGit(input.repositoryCwd, ["update-ref", mergeRef, mergeCommit], {
          projectRoot: input.projectRoot,
          worktreePath: mergePath,
        });
        if (written.code !== 0) {
          return yield* failure(
            "orchestration_error",
            `Unable to keep the validated merge: ${commandText(written.stdout, written.stderr)}`,
          );
        }
        const checkout = yield* baseCheckoutFor(input.repositoryCwd, input.baseBranch);
        const ids = `Base: ${baseCommit}\nTask: ${taskCommit}\nMerge: ${mergeCommit}`;
        if (checkout === undefined) {
          return textResult(
            `The base branch ${input.baseBranch} is not checked out anywhere; check it out, then: git merge --ff-only ${mergeCommit}\n${ids}`,
          );
        }
        return textResult(
          `Validated. To apply: git -C ${quotePosix(checkout)} merge --ff-only ${mergeCommit}\n${ids}`,
        );
      }).pipe(Effect.ensuring(cleanup));
    });

  const mergeLocked = (input: MergeRepositoryInput, callerThreadId: ThreadId) =>
    Effect.gen(function* () {
      yield* assertFullAccess(callerThreadId);
      const commonGitDir = yield* gitStdout(input.repositoryCwd, [
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
      ]);
      const repositoryKey = yield* fileSystem
        .realPath(commonGitDir)
        .pipe(Effect.orElseSucceed(() => commonGitDir));
      const commitOf = (branch: string) =>
        gitStdout(input.repositoryCwd, [
          "rev-parse",
          "--verify",
          `refs/heads/${branch}^{commit}`,
        ]).pipe(Effect.orElseSucceed(() => ""));
      const key = [callerThreadId, input.taskId, input.message ?? ""].join("\n");
      const report = (step: string) => void doing.set(key, step);
      return yield* mergeSoon({
        key,
        // A result for commits that are no longer the newest is worth nothing.
        version: `${yield* commitOf(input.taskBranch)} ${yield* commitOf(input.baseBranch)}`,
        work: Effect.suspend(() => {
          report("another merge in this repository");
          return mergeLocks.withLock(
            repositoryKey,
            Effect.gen(function* () {
              // Modes can change while another merge holds this repository's lock.
              yield* assertFullAccess(callerThreadId);
              report("the merge itself");
              return yield* validateMerge(input, report);
            }),
          );
        }).pipe(Effect.ensuring(Effect.sync(() => doing.delete(key)))),
        still: (ranMs) =>
          Effect.sync(() =>
            textResult(
              `Still running after ${formatDuration(ranMs)}: ${doing.get(key) ?? "the merge"}\nIt goes on. Do other work, then call merge_task again for the result.`,
            ),
          ),
      });
    });

  return MergeTaskMcpService.of({
    merge: (callerScope, input, task) =>
      Effect.gen(function* () {
        const scope = yield* requireThreadScope(callerScope, "merge_task");
        if (!scope.capabilities.has("orchestration")) {
          return yield* failure(
            "capability_denied",
            "This MCP credential does not grant orchestration capabilities.",
          );
        }
        const caller = yield* threadManagement
          .getThreadRecords(scope.thread.threadId, [])
          .pipe(Effect.mapError((error) => orchestrationError("read the calling thread", error)));
        if (caller.thread.lineage.relationshipToParent === "subagent") {
          return yield* failure(
            "invalid_request",
            "Only the lead chat that owns the task can merge it.",
          );
        }
        if (
          task.status !== "completed" &&
          task.status !== "failed" &&
          task.status !== "cancelled" &&
          task.status !== "interrupted"
        ) {
          return yield* failure("invalid_request", "The task is still running.");
        }
        if (task.worktree?.branch == null) {
          return yield* failure("invalid_request", "The task has no worktree branch to merge.");
        }
        const child = yield* readTaskRuns(task.childThreadId, {
          runIds: task.childRunId === null ? [] : [task.childRunId],
        });
        if (caller.thread.projectId !== child.thread.projectId) {
          return yield* failure(
            "invalid_request",
            "The task does not belong to this lead's repository.",
          );
        }
        yield* assertTaskCurrentlyFinished(task.childThreadId);
        // Follow-ups reuse the checkout created by the child's original run.
        const preparation =
          child.runs.find((candidate) => candidate.id === task.childRunId)?.workspacePreparation ??
          (yield* readTaskRuns(task.childThreadId)).runs[0]?.workspacePreparation;
        if (preparation?.type !== "worktree") {
          return yield* failure("invalid_request", "The task was not started from a base branch.");
        }
        if (preparation.baseBranch === undefined) {
          return yield* failure("invalid_request", "The task did not record its base branch.");
        }
        const projectOption = yield* projects
          .getById(child.thread.projectId)
          .pipe(Effect.mapError((error) => orchestrationError("read the project", error)));
        if (Option.isNone(projectOption)) {
          return yield* failure("invalid_request", "The task project no longer exists.");
        }
        const project = projectOption.value;
        const repositoryCwd =
          "sourcePath" in preparation && preparation.sourcePath !== undefined
            ? preparation.sourcePath
            : project.workspaceRoot;
        return yield* mergeLocked(
          {
            taskId: input.taskId,
            taskBranch: task.worktree.branch,
            taskWorktreePath: task.worktree.path,
            repositoryCwd,
            projectRoot: project.workspaceRoot,
            baseBranch: preparation.baseBranch,
            ...(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(preparation.baseRef)
              ? { baseCommit: preparation.baseRef }
              : {}),
            message: input.message,
            childThreadId: task.childThreadId,
            projectId: child.thread.projectId,
          },
          scope.thread.threadId,
        );
      }),
  });
});

export const layer = Layer.effect(MergeTaskMcpService, make);
