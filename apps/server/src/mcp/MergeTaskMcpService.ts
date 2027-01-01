import {
  type OrchestratorMcpMergeTaskInput,
  type OrchestratorMcpMergeTaskResult,
  OrchestratorMcpFailure,
  type NodeId,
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
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import type { ProjectionRecordFilter } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  finishTemporaryCheckout,
  makeTemporaryCheckout,
} from "../retention/unfinishedCheckouts.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { MERGE_TASK_REFS_PREFIX } from "../retention/gitLeftovers.ts";
import * as AnswerSoon from "../utils/answerSoon.ts";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";
import { type McpInvocationScope, requireThreadScope } from "./McpInvocationContext.ts";
import type { DelegateTaskDetails } from "./delegateTaskDetails.ts";

const CHECK_TIMEOUT = "30 minutes";
/** A full checkout of a large repository on a busy computer takes minutes. */
const CHECKOUT_TIMEOUT = "15 minutes";
const OUTPUT_TAIL_BYTES = 4096;
const MERGE_WORKTREE_PREFIX = ".merge-task-";
const GIT_HOOKS_OFF = ["-c", "core.hooksPath=/dev/null"] as const;
const mergeKey = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const withNothingChanged = (message: string) =>
  /Nothing (?:changed|to merge)\.$/u.test(message) ? message : `${message} Nothing changed.`;

const failure = (code: OrchestratorMcpFailure["code"], message: string) =>
  new OrchestratorMcpFailure({ code, message: withNothingChanged(message) });

const withoutNothingChanged = (message: string) => message.replace(/\s*Nothing changed\.$/u, "");

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const textResult = (text: string): OrchestratorMcpMergeTaskResult => ({ text });

type MergeAnswer =
  | OrchestratorMcpMergeTaskResult
  | ((checkout: string | undefined) => OrchestratorMcpMergeTaskResult);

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
      input: Omit<OrchestratorMcpMergeTaskInput, "taskId"> & { readonly taskId: NodeId },
      task: DelegateTaskDetails,
    ) => Effect.Effect<OrchestratorMcpMergeTaskResult, OrchestratorMcpFailure>;
    /** Merges the tasks one after another, checks the result once and names what was left out. */
    readonly mergeSeveral: (
      scope: McpInvocationScope,
      input: Omit<OrchestratorMcpMergeTaskInput, "taskId">,
      tasks: ReadonlyArray<{
        readonly taskId: NodeId;
        readonly task: Result.Result<DelegateTaskDetails, OrchestratorMcpFailure>;
      }>,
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
  readonly baseCommit?: string;
  readonly message?: string | undefined;
  readonly childThreadId: ThreadId;
  readonly projectId: ProjectId;
}

/** A task that is not part of the merge, and why. */
interface LeftOut {
  readonly taskId: string;
  readonly reason: string;
}

const leftOutText = (leftOut: ReadonlyArray<LeftOut>) =>
  leftOut.length === 0
    ? ""
    : `\nLeft out:\n${leftOut
        .map(({ taskId, reason }) => `${taskId}: ${withoutNothingChanged(reason)}`)
        .join("\n")}`;

const nothingToApply = (leftOut: ReadonlyArray<LeftOut>) =>
  textResult(`Nothing to apply.${leftOutText(leftOut)}`);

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
  const mergeSoon = yield* AnswerSoon.make<MergeAnswer, OrchestratorMcpFailure>({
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

  /** Where the person's signing keys are: only for the commit they asked Git to sign. */
  const signingEnvironment = (): NodeJS.ProcessEnv =>
    Object.fromEntries(
      Object.entries(hostEnv).filter(([key]) =>
        ["SSH_AUTH_SOCK", "GNUPGHOME", "GPG_TTY"].includes(key),
      ),
    );

  const runGit = (
    cwd: string,
    args: ReadonlyArray<string>,
    options: {
      readonly timeout?: ProcessRunner.ProcessRunInput["timeout"];
      readonly stdin?: string;
      readonly projectRoot?: string;
      readonly worktreePath?: string;
      readonly env?: NodeJS.ProcessEnv;
    } = {},
  ) =>
    processRunner
      .run({
        command: "git",
        args: [...GIT_HOOKS_OFF, ...args],
        stdin: options.stdin,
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
          // Where Git's own settings are, the person's name among them, when not under HOME.
          ...(hostEnv.XDG_CONFIG_HOME === undefined
            ? {}
            : { XDG_CONFIG_HOME: hostEnv.XDG_CONFIG_HOME }),
          ...options.env,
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

  const gitStdout = (cwd: string, args: ReadonlyArray<string>, env: NodeJS.ProcessEnv = {}) =>
    runGit(cwd, args, { env }).pipe(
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
        "--ignore-submodules=none",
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
        `The task's worktree has uncommitted changes:\n${files.join("\n")}\nCommit them in ${displayPath(input.taskWorktreePath)} or ask the task to. Nothing changed.`,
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
          : Effect.fail(
              failure(
                "invalid_request",
                "The task is still running. Merge it once its result arrives.",
              ),
            ),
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

  /** The task's commit, once it is known to be complete and to build on the base. */
  const readyTaskCommit = (input: MergeRepositoryInput) =>
    Effect.gen(function* () {
      const taskCommit = yield* resolveRef(
        input.repositoryCwd,
        `refs/heads/${input.taskBranch}`,
        `Branch ${input.taskBranch} does not exist.`,
      );
      yield* validateTaskWorktree(input, taskCommit);
      yield* resolveRef(
        input.repositoryCwd,
        `refs/heads/${input.baseBranch}`,
        `Branch ${input.baseBranch} does not exist.`,
      );
      if (input.baseCommit !== undefined) {
        const ancestor = yield* runGit(input.repositoryCwd, [
          "merge-base",
          "--is-ancestor",
          input.baseCommit,
          `refs/heads/${input.baseBranch}`,
        ]);
        if (ancestor.code !== 0) {
          return yield* failure(
            "invalid_request",
            `Base branch ${input.baseBranch} no longer contains the task's base commit. Merge ${input.taskBranch} by hand.`,
          );
        }
      }
      return taskCommit;
    });

  const applyTo = (checkout: string, command: string) =>
    `git -C ${quotePosix(checkout)} ${command}`;

  /** Merges in the object store alone: no checkout, so the size of the repository hardly matters. */
  const mergeCommits = (
    input: MergeRepositoryInput,
    onto: string,
    taskCommit: string,
    attributesFrom: string,
    sign: boolean,
  ) =>
    Effect.gen(function* () {
      const nothingNew = yield* runGit(input.repositoryCwd, [
        "merge-base",
        "--is-ancestor",
        taskCommit,
        onto,
      ]);
      if (nothingNew.code === 0) {
        return {
          reason: `${input.baseBranch} already has every commit of ${input.taskBranch}. Nothing to merge.`,
        };
      }
      const merged = yield* runGit(
        input.repositoryCwd,
        ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", onto, taskCommit],
        { timeout: "5 minutes", env: { GIT_ATTR_SOURCE: attributesFrom } },
      );
      const [tree, ...conflicts] = merged.stdout.split("\0").filter(Boolean);
      if (merged.code === 1 && conflicts.length > 0) {
        const files = displayPaths(conflicts);
        const more =
          conflicts.length > files.length ? ` and ${conflicts.length - files.length} more` : "";
        return {
          conflict: true,
          reason:
            files.length === 1
              ? `Merge conflict in: ${files[0]}.`
              : `Merge conflict in:\n${files.join("\n")}${more}`,
        };
      }
      if (merged.code !== 0 || tree === undefined) {
        return { reason: `Merge failed.\n${commandText("", merged.stderr)}` };
      }
      const message = input.message?.trim() || `Merge task ${input.taskId}`;
      const commit = yield* gitStdout(
        input.repositoryCwd,
        ["commit-tree", ...(sign ? ["-S"] : []), tree, "-p", onto, "-p", taskCommit, "-m", message],
        sign ? signingEnvironment() : {},
      );
      return { commit };
    });

  /** Runs the project's merge checks on `mergeCommit` in a checkout of its own. */
  const runMergeChecks = (
    input: MergeRepositoryInput,
    mergeCommit: string,
    setupCommand: string | undefined,
    mergeChecks: ReadonlyArray<string>,
    report: (step: string) => void,
  ) =>
    Effect.gen(function* () {
      yield* fileSystem
        .makeDirectory(config.worktreesDir, { recursive: true })
        .pipe(
          Effect.mapError((error) =>
            orchestrationError("create the merge worktree directory", error),
          ),
        );
      const mergeHome = yield* fileSystem
        .makeTempDirectory({ directory: config.worktreesDir, prefix: MERGE_WORKTREE_PREFIX })
        .pipe(
          Effect.mapError((error) =>
            orchestrationError("create the temporary merge directory", error),
          ),
        );
      const mergePath = path.join(mergeHome, "checkout");
      const inMergeWorktree = {
        timeout: CHECKOUT_TIMEOUT,
        projectRoot: input.projectRoot,
        worktreePath: mergePath,
      } as const;
      const cleanup = finishTemporaryCheckout(mergeHome, mergeCommit, () =>
        runGit(input.repositoryCwd, ["worktree", "remove", "--force", mergePath], inMergeWorktree),
      ).pipe(Effect.ignore({ log: true }));
      return yield* Effect.gen(function* () {
        yield* makeTemporaryCheckout(mergeHome, mergeCommit).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.mapError((error) => orchestrationError("prepare the merge checkout", error)),
        );
        const added = yield* runGit(
          input.repositoryCwd,
          ["worktree", "add", "--detach", mergePath, mergeCommit],
          inMergeWorktree,
        );
        if (added.code !== 0) {
          return yield* failure(
            "orchestration_error",
            `Unable to create the temporary merge worktree: ${commandText(added.stdout, added.stderr)}`,
          );
        }
        for (const [label, command] of [
          ...(setupCommand === undefined ? [] : [["project setup", setupCommand] as const]),
          ...mergeChecks.map((check) => [check, check] as const),
        ]) {
          report(label);
          const result = yield* runMergeCheck(command, mergePath, input.projectRoot).pipe(
            Effect.mapError((error) =>
              orchestrationError(
                label === "project setup" ? "run project setup" : "run a merge check",
                error,
              ),
            ),
          );
          if (result.timedOut || result.code !== 0) return checkFailureText(label, result);
        }
        return null;
      }).pipe(Effect.ensuring(cleanup), Effect.scoped);
    });

  /** `several` answers for tasks merged together, else for the only one. */
  const validateMerge = (
    inputs: readonly [MergeRepositoryInput, ...MergeRepositoryInput[]],
    leftOutBefore: ReadonlyArray<LeftOut>,
    several: boolean,
    report: (step: string) => void,
  ) =>
    Effect.gen(function* () {
      const [first] = inputs;
      const { repositoryCwd, baseBranch } = first;
      const ready = yield* Effect.forEach(
        inputs,
        (input) =>
          readyTaskCommit(input).pipe(
            Effect.map((taskCommit) => ({ input, taskCommit })),
            Effect.result,
          ),
        { concurrency: 4 },
      );
      const leftOut: Array<LeftOut> = [...leftOutBefore];
      const candidates: Array<{
        readonly input: MergeRepositoryInput;
        readonly taskCommit: string;
      }> = [];
      for (const [index, result] of ready.entries()) {
        if (Result.isSuccess(result)) candidates.push(result.success);
        else if (!several) return yield* result.failure;
        else leftOut.push({ taskId: inputs[index]!.taskId, reason: result.failure.message });
      }
      if (candidates.length === 0) return nothingToApply(leftOut);

      const baseCommit = yield* resolveRef(
        repositoryCwd,
        `refs/heads/${baseBranch}`,
        `Branch ${baseBranch} does not exist.`,
      );
      const projectFileResult = yield* runGit(repositoryCwd, [
        "show",
        `${baseCommit}:${T3_PROJECT_FILE_NAME}`,
      ]);
      const projectFile =
        projectFileResult.code === 0 ? parseT3ProjectFile(projectFileResult.stdout) : null;
      if (projectFileResult.code === 0 && projectFile === null) {
        return textResult("Check failed: t3.json is invalid. Nothing changed.");
      }
      const signing = yield* runGit(repositoryCwd, [
        "config",
        "--type=bool",
        "--get",
        "commit.gpgsign",
      ]);
      let mergeCommit = baseCommit;
      const merged: typeof candidates = [];
      for (const candidate of candidates) {
        const { input, taskCommit } = candidate;
        const step = yield* mergeCommits(
          input,
          mergeCommit,
          taskCommit,
          baseCommit,
          signing.stdout.trim() === "true",
        );
        if (step.commit !== undefined) {
          mergeCommit = step.commit;
          merged.push(candidate);
        } else if (several) {
          leftOut.push({ taskId: input.taskId, reason: step.reason });
        } else {
          const reason = withNothingChanged(step.reason);
          if (!step.conflict) return textResult(reason);
          const command = `merge ${quotePosix(`refs/heads/${input.taskBranch}`)}`;
          return (checkout: string | undefined) =>
            textResult(
              checkout === undefined ? reason : `${reason}\nRun ${applyTo(checkout, command)}`,
            );
        }
      }
      if (merged.length === 0) return nothingToApply(leftOut);

      const mergeChecks = projectFile?.mergeChecks ?? [];
      if (mergeChecks.length > 0) {
        const failed = yield* runMergeChecks(
          first,
          mergeCommit,
          projectFile?.scripts?.find((script) => script.runOnWorktreeCreate === true)?.command,
          mergeChecks,
          report,
        );
        if (failed !== null) return textResult(`${failed}${leftOutText(leftOut)}`);
      }

      for (const { input, taskCommit } of merged) {
        const finished = yield* taskCurrentlyFinished(input.childThreadId);
        const taskCommitAfter = yield* gitStdout(repositoryCwd, [
          "rev-parse",
          "--verify",
          `refs/heads/${input.taskBranch}^{commit}`,
        ]).pipe(Effect.orElseSucceed(() => ""));
        if (!finished || taskCommitAfter !== taskCommit) {
          return textResult(
            `${several ? `Task ${input.taskId}` : "The task"} changed while checks ran. Nothing changed; call merge_task again.`,
          );
        }
      }
      const baseCommitAfter = yield* gitStdout(repositoryCwd, [
        "rev-parse",
        "--verify",
        `refs/heads/${baseBranch}^{commit}`,
      ]).pipe(Effect.orElseSucceed(() => ""));
      if (baseCommitAfter !== baseCommit) {
        return textResult("The base moved. Nothing changed; call merge_task again.");
      }

      yield* Effect.forEach(
        merged,
        ({ input, taskCommit }) => validateTaskWorktree(input, taskCommit),
        { concurrency: 4, discard: true },
      );
      const mergeRef = `${MERGE_TASK_REFS_PREFIX}/${refFragment(merged.at(-1)!.input.taskId)}`;
      // A commit can land during the final worktree checks. Publish the merge only
      // in the same Git transaction that verifies all of its input commits.
      const verifiedRefs = new Map<string, string>([[`refs/heads/${baseBranch}`, baseCommit]]);
      for (const { input, taskCommit } of merged) {
        verifiedRefs.set(`refs/heads/${input.taskBranch}`, taskCommit);
      }
      const written = yield* runGit(repositoryCwd, ["update-ref", "--stdin", "-z"], {
        stdin: [
          ...Array.from(verifiedRefs, ([ref, commit]) => `verify ${ref}\0${commit}\0`),
          `update ${mergeRef}\0${mergeCommit}\0\0`,
        ].join(""),
      });
      if (written.code !== 0) {
        const detail = commandText(written.stdout, written.stderr);
        if (/\bbut expected\b/i.test(detail)) {
          return yield* failure(
            "orchestration_error",
            "A branch moved before the merge was saved. Call merge_task again.",
          );
        }
        if (/Unable to create .*\.lock|cannot lock ref/i.test(detail)) {
          return yield* failure(
            "orchestration_error",
            "Another Git operation holds a ref lock. Wait and call merge_task again.",
          );
        }
        return yield* failure(
          "orchestration_error",
          `Unable to keep the validated merge: ${detail}`,
        );
      }
      const ids = [
        `Base: ${baseCommit}`,
        several
          ? `Tasks: ${merged.map(({ input }) => input.taskId).join(", ")}`
          : `Task: ${merged[0]!.taskCommit}`,
        `Merge: ${mergeCommit}`,
      ].join("\n");
      return (checkout: string | undefined) =>
        textResult(
          `${
            checkout === undefined
              ? `The base branch ${baseBranch} is not checked out anywhere; check it out, then: git merge --ff-only ${mergeCommit}`
              : `Validated. To apply: ${applyTo(checkout, `merge --ff-only ${mergeCommit}`)}`
          }\n${ids}${leftOutText(leftOut)}`,
        );
    });

  const repositoryKeyOf = (repositoryCwd: string) =>
    gitStdout(repositoryCwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).pipe(
      Effect.flatMap((commonGitDir) =>
        fileSystem.realPath(commonGitDir).pipe(Effect.orElseSucceed(() => commonGitDir)),
      ),
    );

  const mergeLocked = (
    inputs: readonly [MergeRepositoryInput, ...MergeRepositoryInput[]],
    callerThreadId: ThreadId,
    leftOutBefore: ReadonlyArray<LeftOut> = [],
    several = false,
  ) =>
    Effect.gen(function* () {
      yield* assertFullAccess(callerThreadId);
      const [first, ...others] = inputs;
      const { repositoryCwd, baseBranch } = first;
      const repositoryKey = yield* repositoryKeyOf(repositoryCwd);
      const together: [MergeRepositoryInput, ...MergeRepositoryInput[]] = [first];
      const leftOut = [...leftOutBefore];
      for (const input of others) {
        const sameRepository = yield* repositoryKeyOf(input.repositoryCwd).pipe(
          Effect.map((key) => key === repositoryKey),
          Effect.orElseSucceed(() => false),
        );
        if (sameRepository && input.baseBranch === baseBranch) together.push(input);
        else {
          leftOut.push({
            taskId: input.taskId,
            reason: `It goes into ${sameRepository ? `${input.baseBranch}, not ${baseBranch}` : "another repository"}. Merge it on its own.`,
          });
        }
      }
      const commitOf = (branch: string) =>
        gitStdout(repositoryCwd, ["rev-parse", "--verify", `refs/heads/${branch}^{commit}`]).pipe(
          Effect.orElseSucceed(() => ""),
        );
      // The answer names the skipped tasks too. Only identical requests can share it.
      const key = mergeKey([
        callerThreadId,
        repositoryKey,
        baseBranch,
        several,
        together.map(({ taskId, taskBranch }) => [taskId, taskBranch]),
        leftOut,
        first.message ?? "",
      ]);
      const report = (step: string) => void doing.set(key, step);
      const answer = yield* mergeSoon({
        key,
        // A result for commits that are no longer the newest is worth nothing.
        version: (yield* Effect.forEach(
          [...together.map(({ taskBranch }) => taskBranch), baseBranch],
          commitOf,
        )).join(" "),
        work: Effect.suspend(() => {
          report("another merge in this repository");
          return mergeLocks.withLock(
            repositoryKey,
            Effect.gen(function* () {
              // Modes can change while another merge holds this repository's lock.
              yield* assertFullAccess(callerThreadId);
              report("the merge itself");
              return yield* validateMerge(together, leftOut, several, report);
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
      // The branch may move to another checkout during checks or while the answer waits for a retry.
      return typeof answer === "function"
        ? answer(yield* baseCheckoutFor(repositoryCwd, baseBranch))
        : answer;
    });

  const readLead = (callerScope: McpInvocationScope) =>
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
      const { projectId, worktreePath: checkout } = caller.thread;
      return { threadId: scope.thread.threadId, projectId, checkout };
    });

  /**
   * A base branch by the name it has now. A new chat's branch gets its real name in the background,
   * which can be after the chat started a task from it. Git notes the rename in the branch's log.
   */
  const currentBranchName = (
    repositoryCwd: string,
    leadCheckout: string | null,
    recorded: string,
  ): Effect.Effect<string> =>
    Effect.gen(function* () {
      const known = yield* runGit(repositoryCwd, [
        "show-ref",
        "--verify",
        "--quiet",
        `refs/heads/${recorded}`,
      ]);
      if (known.code === 0) return recorded;
      const head = yield* gitStdout(leadCheckout ?? repositoryCwd, ["symbolic-ref", "HEAD"]);
      const log = yield* gitStdout(repositoryCwd, ["reflog", "show", "--format=%gs", head, "--"]);
      return log
        .split("\n")
        .some((line) => line.startsWith(`Branch: renamed refs/heads/${recorded} to `))
        ? head.replace(/^refs\/heads\//u, "")
        : recorded;
    }).pipe(Effect.orElseSucceed(() => recorded));

  /** Where the task's work is and where it goes, or why it cannot be merged. */
  const mergeInputFor = (
    lead: Effect.Success<ReturnType<typeof readLead>>,
    taskId: string,
    message: string | undefined,
    task: DelegateTaskDetails,
  ): Effect.Effect<MergeRepositoryInput, OrchestratorMcpFailure> =>
    Effect.gen(function* () {
      const { projectId: callerProjectId } = lead;
      if (
        task.status !== "completed" &&
        task.status !== "failed" &&
        task.status !== "cancelled" &&
        task.status !== "interrupted"
      ) {
        return yield* failure(
          "invalid_request",
          "The task is still running. Merge it once its result arrives.",
        );
      }
      if (task.worktree?.branch == null) {
        return yield* failure("invalid_request", "The task has no worktree branch to merge.");
      }
      const child = yield* readTaskRuns(task.childThreadId, {
        runIds: task.childRunId === null ? [] : [task.childRunId],
      });
      if (callerProjectId !== child.thread.projectId) {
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
      return {
        taskId,
        taskBranch: task.worktree.branch,
        taskWorktreePath: task.worktree.path,
        repositoryCwd,
        projectRoot: project.workspaceRoot,
        baseBranch: yield* currentBranchName(repositoryCwd, lead.checkout, preparation.baseBranch),
        ...(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(preparation.baseRef)
          ? { baseCommit: preparation.baseRef }
          : {}),
        message,
        childThreadId: task.childThreadId,
        projectId: child.thread.projectId,
      };
    });

  return MergeTaskMcpService.of({
    merge: (callerScope, input, task) =>
      Effect.gen(function* () {
        const lead = yield* readLead(callerScope);
        const target = yield* mergeInputFor(lead, input.taskId, input.message, task);
        return yield* mergeLocked([target], lead.threadId);
      }),
    mergeSeveral: (callerScope, input, tasks) =>
      Effect.gen(function* () {
        const lead = yield* readLead(callerScope);
        const leftOut: Array<LeftOut> = [];
        const targets: Array<MergeRepositoryInput> = [];
        for (const { taskId, task } of tasks) {
          const target = yield* Effect.fromResult(task).pipe(
            Effect.flatMap((details) => mergeInputFor(lead, taskId, input.message, details)),
            Effect.result,
          );
          if (Result.isSuccess(target)) targets.push(target.success);
          else leftOut.push({ taskId, reason: target.failure.message });
        }
        const [first, ...others] = targets;
        if (first === undefined) return nothingToApply(leftOut);
        return yield* mergeLocked([first, ...others], lead.threadId, leftOut, true);
      }),
  });
});

export const layer = Layer.effect(MergeTaskMcpService, make);
