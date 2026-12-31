import { ProjectId, T3_PROJECT_FILE_NAME, type ProjectScript } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  projectScriptRuntimeEnv,
  projectScriptsInheritDefaults,
  resolveProjectScripts,
  settleProjectScript,
  setupProjectScript,
} from "@t3tools/shared/projectScripts";
import { TERMINAL_SIZE_MARK } from "@t3tools/shared/terminalModes";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import {
  declaredSetupScript,
  holdsStrangersPullRequest,
  isOwnSetupCommand,
} from "./ownSetupCommand.ts";
import * as ProjectService from "./ProjectService.ts";

export interface ProjectSetupScriptRunnerResultNoScript {
  readonly status: "no-script";
}

export interface ProjectSetupScriptRunnerResultStarted {
  readonly status: "started";
  readonly scriptId: string;
  readonly scriptName: string;
  readonly scriptCommand: string;
  readonly terminalId: string;
  readonly cwd: string;
  /** False when the script's `async` flag asks the agent to wait for it. */
  readonly async: boolean;
  /**
   * Resolves when the script's shell prints the completion sentinel. The
   * exit code is null when the terminal exited or was closed before the
   * sentinel arrived. Only present when `observeCompletion` was requested.
   * An exit code of 0 closes the setup shell if it has nothing left running.
   */
  readonly completion?: Effect.Effect<ProjectSetupScriptCompletion>;
}

/**
 * The worktree's own t3.json declares another setup command than the project has, as a stranger's
 * pull request can, or the worktree holds a pull request from another repository, whose files the
 * command would run. It did not run. It waits in the terminal, typed but not entered.
 */
export interface ProjectSetupScriptRunnerResultDiffers {
  readonly status: "differs";
  /** The command is the project's own; the checkout is a pull request from another repository. */
  readonly otherRepository?: true;
  readonly scriptName: string;
  readonly scriptCommand: string;
  /** Null in a subagent's worktree, where nobody looks, and when no terminal opened. */
  readonly terminalId: string | null;
}

export interface ProjectSetupScriptCompletion {
  readonly exitCode: number | null;
  readonly durationMs: number;
}

export interface ProjectSetupScriptOutputLine {
  readonly line: string;
}

export type ProjectSetupScriptRunnerResult =
  | ProjectSetupScriptRunnerResultNoScript
  | ProjectSetupScriptRunnerResultDiffers
  | ProjectSetupScriptRunnerResultStarted;

export interface ProjectSetupScriptRunnerInput {
  readonly threadId: string;
  readonly projectId?: string;
  readonly projectCwd?: string;
  readonly worktreePath: string;
  readonly preferredTerminalId?: string;
  /** Which project script to run. Defaults to the worktree setup script. */
  readonly trigger?: "setup" | "settle";
  /**
   * For a worktree just created: when the project inherits its scripts and
   * none is a setup script, run the setup script from the worktree's own
   * t3.json, so a repository's setup applies without importing it first. Only
   * a command the project or the repository's main checkout has runs without asking.
   */
  readonly useWorktreeProjectFile?: boolean;
  /** The project's own folder, when `project.workspaceRoot` is the checkout a worktree came from. */
  readonly projectRoot?: string;
  /** Allows setup scripts to defer optional work in a subagent's worktree. */
  readonly subagentWorktree?: boolean;
  readonly project?: {
    readonly id: ProjectId;
    readonly workspaceRoot: string;
    readonly scripts: ReadonlyArray<ProjectScript>;
  };
  /**
   * Wrap the command so the shell reports its exit code back through the
   * terminal stream, and forward cleaned output lines while it runs. The
   * bootstrap flow uses this to drive the worktree setup card.
   */
  readonly observeCompletion?: {
    readonly onOutputLine?: (line: string) => Effect.Effect<void>;
  };
}

export class ProjectSetupScriptOperationError extends Schema.TaggedError<ProjectSetupScriptOperationError>()(
  "ProjectSetupScriptOperationError",
  {
    threadId: Schema.String,
    projectId: Schema.optional(Schema.String),
    projectCwd: Schema.optional(Schema.String),
    worktreePath: Schema.String,
    operation: Schema.Literals(["resolveProject", "readSettings", "openTerminal", "writeCommand"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Project setup script operation '${this.operation}' failed for thread '${this.threadId}' in '${this.worktreePath}'.`;
  }
}

export class ProjectSetupScriptProjectNotFoundError extends Schema.TaggedError<ProjectSetupScriptProjectNotFoundError>()(
  "ProjectSetupScriptProjectNotFoundError",
  {
    threadId: Schema.String,
    projectId: Schema.optional(Schema.String),
    projectCwd: Schema.optional(Schema.String),
    worktreePath: Schema.String,
  },
) {
  override get message(): string {
    return `Project was not found for setup script execution for thread '${this.threadId}' in '${this.worktreePath}'.`;
  }
}

export const ProjectSetupScriptRunnerError = Schema.Union([
  ProjectSetupScriptOperationError,
  ProjectSetupScriptProjectNotFoundError,
]);
export type ProjectSetupScriptRunnerError = typeof ProjectSetupScriptRunnerError.Type;

export class ProjectSetupScriptRunner extends Context.Service<
  ProjectSetupScriptRunner,
  {
    readonly runForThread: (
      input: ProjectSetupScriptRunnerInput,
    ) => Effect.Effect<ProjectSetupScriptRunnerResult, ProjectSetupScriptRunnerError>;
    /** Foreground setup takes priority over interruptible background preparation. */
    readonly whenIdle: <A, E, R>(
      task: Effect.Effect<A, E, R>,
      quietForMs: number,
    ) => Effect.Effect<void, E, R>;
  }
>()("t3/project/ProjectSetupScriptRunner") {}

/** @public Service construction is part of the canonical Effect module API. */
/**
 * Marker the wrapped setup command echoes so the exit code can be read from
 * the PTY stream. Each run gets its own random token so script output cannot
 * spoof completion, and the sentinel pattern is built per run from it.
 */
const COMPLETION_SENTINEL_PREFIX = "__T3_SETUP_DONE__";
const OUTPUT_LINE_MAX_LENGTH = 400;
/** A partial line longer than this is a byte stream, not a line. Keep only the tail. */
const PARTIAL_LINE_MAX_LENGTH = 4_096;

function completionSentinel(token: string): string {
  return `${COMPLETION_SENTINEL_PREFIX}_${token}:`;
}

function completionSentinelPattern(token: string): RegExp {
  return new RegExp(`${COMPLETION_SENTINEL_PREFIX}_${token}:(-?\\d+)`);
}

/** Removes ANSI escape sequences and cursor controls so lines can be shown as plain text. */
function stripTerminalControl(text: string): string {
  return (
    text
      .replace(
        // eslint-disable-next-line no-control-regex -- ANSI escape sequences start with ESC.
        /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Za-z0-9]|\x1b[=>]/g,
        "",
      )
      // eslint-disable-next-line no-control-regex -- removing control characters is the point.
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "")
  );
}

type CompletionShell = "posix" | "fish" | "powershell";

/**
 * Predicts the shell TerminalManager will spawn for the setup terminal. The
 * manager takes `$SHELL` on POSIX and PowerShell on Windows, falling back to
 * other shells only when that one fails to spawn.
 */
function resolveCompletionShell(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): CompletionShell {
  if (platform === "win32") return "powershell";
  const shell = env.SHELL ?? "";
  const name = shell.split("/").at(-1) ?? shell;
  if (name === "fish") return "fish";
  if (name === "pwsh" || name === "powershell") return "powershell";
  return "posix";
}

/**
 * Builds the shell input for the setup script. The command runs inside a
 * block and the block closes on its own line, so a trailing `# comment` or a
 * heredoc terminator in the command cannot swallow the sentinel. The shell
 * reads the whole block before running any of it, so a script that reads
 * stdin cannot consume the sentinel line either. Lines are separated by `\r`
 * because that is the Enter key for every shell's line editor.
 */
function wrapCommandForCompletion(
  command: string,
  shell: CompletionShell,
  sentinel: string,
  keepShellState: boolean,
): string {
  const body = command.replace(/\r?\n/g, "\r");
  switch (shell) {
    case "powershell":
      return `$global:LASTEXITCODE = $null; ${keepShellState ? "." : "&"} {\r${body}\r}; if ($null -ne $LASTEXITCODE) { $__t3c = $LASTEXITCODE } elseif ($?) { $__t3c = 0 } else { $__t3c = 1 }; Write-Host "${sentinel}$__t3c"`;
    case "fish":
      return `begin\r${body}\rend; printf '\\n${sentinel}%s\\n' $status`;
    case "posix":
      return `${keepShellState ? `{ ${body}\r}` : `( ${body}\r)`}; printf '\\n${sentinel}%s\\n' "$?"`;
  }
}

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const scope = yield* Effect.scope;
  const projects = yield* ProjectService.ProjectService;
  const terminalManager = yield* TerminalManager.TerminalManager;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const crypto = yield* Crypto.Crypto;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* Effect.serviceOption(GitVcsDriver.GitVcsDriver);
  const completionShell = resolveCompletionShell(
    yield* HostProcess.Platform,
    yield* HostProcess.Environment,
  );
  let activeSetups = 0;
  let lastSetupEndedAt = -Infinity;
  let foregroundStarted = Deferred.makeUnsafe<void>();
  const whenIdle: ProjectSetupScriptRunner["Service"]["whenIdle"] = (task, quietForMs) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (activeSetups > 0 || now - lastSetupEndedAt < quietForMs) return;
      yield* Effect.raceFirst(task.pipe(Effect.asVoid), Deferred.await(foregroundStarted));
    });

  /**
   * Watches the setup terminal for the completion sentinel. Terminal output is
   * a byte stream, so partial lines are buffered until a newline. The
   * subscription is torn down once the sentinel, an exit, or a close arrives.
   */
  const observeTerminalCompletion = (input: {
    readonly threadId: string;
    readonly terminalId: string;
    /** Per-run sentinel, so only this run's wrapper can settle completion. */
    readonly sentinel: string;
    readonly sentinelPattern: RegExp;
    /** The shell echoes typed input; lines ending with these are the wrapper, not output. */
    readonly echoedWrapperLines: ReadonlyArray<string>;
    readonly onOutputLine: ((line: string) => Effect.Effect<void>) | undefined;
  }) =>
    Effect.gen(function* () {
      const startedAtMs = yield* Clock.currentTimeMillis;
      const done = yield* Deferred.make<ProjectSetupScriptCompletion>();
      // The shell redraws its prompt just after the sentinel. Closing before
      // that would read the redraw as new activity and keep an idle shell.
      const promptReturned = yield* Deferred.make<void>();
      let lineBuffer = "";
      let settled = false;

      const settle = (exitCode: number | null) =>
        Effect.suspend(() => {
          if (settled) return Effect.void;
          settled = true;
          return Clock.currentTimeMillis.pipe(
            Effect.flatMap((nowMs) =>
              Deferred.succeed(done, { exitCode, durationMs: nowMs - startedAtMs }),
            ),
            Effect.asVoid,
          );
        });

      const handleLine = (rawLine: string) =>
        Effect.suspend(() => {
          const sentinel = input.sentinelPattern.exec(rawLine);
          if (sentinel) {
            const parsed = Number(sentinel[1]);
            return settle(Number.isFinite(parsed) ? parsed : null);
          }
          const cleaned = stripTerminalControl(rawLine).trimEnd();
          if (
            cleaned.length === 0 ||
            cleaned.includes(input.sentinel) ||
            input.echoedWrapperLines.some((echoed) => cleaned.endsWith(echoed)) ||
            input.onOutputLine === undefined
          ) {
            return Effect.void;
          }
          return input.onOutputLine(cleaned.slice(0, OUTPUT_LINE_MAX_LENGTH));
        });

      const unsubscribe = yield* terminalManager.subscribe((event) => {
        if (event.threadId !== input.threadId || event.terminalId !== input.terminalId) {
          return Effect.void;
        }
        if (event.type === "output") {
          // A resize between the sentinel and the prompt is not the shell returning.
          if (TERMINAL_SIZE_MARK.exec(event.data)?.[0] === event.data) return Effect.void;
          lineBuffer += event.data;
          // A bare carriage return is how installers redraw a progress line in
          // place; each redraw becomes a short line of its own instead of
          // being glued into one long one. The wrapper echo is filtered per
          // segment too, which is why `echoedWrapperLines` is split on the
          // same `\r`: a line editor repainting the typed command yields the
          // same segments.
          const lines = lineBuffer.split(/\r\n|\r|\n/);
          lineBuffer = lines.pop() ?? "";
          // A script that never prints a newline must not grow this forever.
          // The sentinel is always on its own line, so keeping the tail is safe.
          if (lineBuffer.length > PARTIAL_LINE_MAX_LENGTH) {
            lineBuffer = lineBuffer.slice(-PARTIAL_LINE_MAX_LENGTH);
          }
          return Effect.forEach(lines, handleLine, { discard: true }).pipe(
            // A prompt has no newline, so it is what remains once the sentinel is in.
            Effect.andThen(
              Effect.suspend(() =>
                settled && lineBuffer.length > 0
                  ? Deferred.succeed(promptReturned, undefined).pipe(Effect.asVoid)
                  : Effect.void,
              ),
            ),
          );
        }
        if (event.type === "exited" || event.type === "closed") {
          return settle(null).pipe(Effect.andThen(Deferred.succeed(promptReturned, undefined)));
        }
        return Effect.void;
      });

      return {
        result: Deferred.await(done),
        // A shell with an empty prompt never prints one; do not wait forever.
        waitForPrompt: Deferred.await(promptReturned).pipe(Effect.timeoutOption("1 second")),
        unsubscribe,
      };
    });

  /** The setup script a checkout's t3.json declares; unreadable or invalid files have none. */
  const worktreeProjectFileSetupScript = (worktreePath: string) =>
    fileSystem.readFileString(path.join(worktreePath, T3_PROJECT_FILE_NAME)).pipe(
      Effect.map((contents): ProjectScript | null => {
        const declared = declaredSetupScript(contents);
        return declared === undefined
          ? null
          : { ...declared, id: "t3json", icon: declared.icon ?? "play", runOnWorktreeCreate: true };
      }),
      Effect.orElseSucceed(() => null),
    );

  const runForThread: ProjectSetupScriptRunner["Service"]["runForThread"] = Effect.fn(
    "ProjectSetupScriptRunner.runForThread",
  )(function* (input) {
    const errorContext = {
      threadId: input.threadId,
      worktreePath: input.worktreePath,
      ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
      ...(input.projectCwd === undefined ? {} : { projectCwd: input.projectCwd }),
    };
    const suppliedProject = input.project;
    const projectById =
      suppliedProject ??
      (input.projectId
        ? yield* projects.getById(ProjectId.make(input.projectId)).pipe(
            Effect.map(Option.getOrUndefined),
            Effect.mapError(
              (cause) =>
                new ProjectSetupScriptOperationError({
                  ...errorContext,
                  operation: "resolveProject",
                  cause,
                }),
            ),
          )
        : null);
    const project =
      suppliedProject ??
      projectById ??
      (input.projectCwd
        ? yield* projects.getByWorkspaceRoot(input.projectCwd).pipe(
            Effect.map(Option.getOrUndefined),
            Effect.mapError(
              (cause) =>
                new ProjectSetupScriptOperationError({
                  ...errorContext,
                  operation: "resolveProject",
                  cause,
                }),
            ),
          )
        : null);

    if (!project) {
      return yield* new ProjectSetupScriptProjectNotFoundError(errorContext);
    }

    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new ProjectSetupScriptOperationError({
            ...errorContext,
            operation: "readSettings",
            cause,
          }),
      ),
    );
    const trigger = input.trigger ?? "setup";
    const scripts = resolveProjectScripts(settings, project);
    const configured =
      trigger === "settle" ? settleProjectScript(scripts) : setupProjectScript(scripts);
    const script =
      configured ??
      (trigger === "setup" &&
      input.useWorktreeProjectFile === true &&
      projectScriptsInheritDefaults(settings, project)
        ? yield* worktreeProjectFileSetupScript(input.worktreePath)
        : null);
    if (!script) {
      return {
        status: "no-script",
      } as const;
    }
    const projectRoot = input.projectRoot ?? project.workspaceRoot;
    const askGit = (cwd: string, args: ReadonlyArray<string>) =>
      Option.isNone(git)
        ? Effect.succeed("")
        : git.value
            .execute({
              operation: "ProjectSetupScriptRunner.ownSetupCommand",
              cwd,
              args,
              allowNonZeroExit: true,
              timeoutMs: 5_000,
            })
            .pipe(
              Effect.map((result) => (result.exitCode === 0 ? result.stdout : "")),
              Effect.orElseSucceed(() => ""),
            );
    // In a pull request from another repository the files a command runs are a stranger's, for
    // both setup and settle commands.
    const otherRepository = yield* holdsStrangersPullRequest({
      checkout: input.worktreePath,
      git: askGit,
    }).pipe(Effect.provideService(Path.Path, path));
    const differs =
      otherRepository ||
      (configured === null &&
        !(yield* isOwnSetupCommand({
          command: script.command,
          projectRoot,
          checkout: input.worktreePath,
          git: askGit,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        )));
    const offered = {
      status: "differs",
      scriptName: script.name,
      scriptCommand: script.command,
      ...(otherRepository ? ({ otherRepository: true } as const) : {}),
    } as const;
    // Subagent worktrees and automatic settles have nobody waiting at a terminal to review the
    // command, and opening a new shell during settlement would hold the worktree open.
    if (differs && (input.subagentWorktree || trigger === "settle")) {
      return { ...offered, terminalId: null };
    }

    // A thread settles again after it is resumed, and an earlier settle shell
    // may still be busy; typing into it would feed its foreground program.
    const terminalId =
      input.preferredTerminalId ??
      (trigger === "settle"
        ? `settle-${script.id}-${(yield* crypto.randomUUIDv4().pipe(Effect.orDie)).slice(0, 8)}`
        : `setup-${script.id}`);
    const cwd = input.worktreePath;
    const env = {
      ...projectScriptRuntimeEnv({
        project: { cwd: project.workspaceRoot },
        worktreePath: input.worktreePath,
      }),
      ...(trigger === "setup" && input.subagentWorktree ? { T3CODE_SUBAGENT_WORKTREE: "1" } : {}),
      // Setup can run before a client attaches. Truecolor probes in tools such
      // as Vite+ wait for terminal replies that nobody can send at that point.
      // Keep TERM's 256-color support without advertising truecolor here.
      COLORTERM: "",
    };
    const openTerminal = terminalManager.open({
      threadId: input.threadId,
      terminalId,
      cwd,
      worktreePath: input.worktreePath,
      // Setup may run before a terminal client attaches to answer color probes.
      env: { ...env, NO_COLOR: "1", FORCE_COLOR: "0" },
    });
    if (differs) {
      const opened = yield* openTerminal.pipe(
        // Any control character could enter the line, or show it as something it is not.
        Effect.andThen(
          /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(script.command)
            ? Effect.void
            : terminalManager.write({
                threadId: input.threadId,
                terminalId,
                data: script.command,
              }),
        ),
        Effect.as(true),
        Effect.catch((cause) =>
          Effect.logWarning("Could not offer the worktree's setup command", {
            ...errorContext,
            cause,
          }).pipe(Effect.as(false)),
        ),
      );
      return { ...offered, terminalId: opened ? terminalId : null };
    }
    const observe = input.observeCompletion;
    const trackSetup = trigger === "setup";
    const completionToken =
      observe || trackSetup
        ? (yield* crypto.randomUUIDv4().pipe(Effect.orDie)).replaceAll("-", "")
        : null;
    const commandLine = completionToken
      ? wrapCommandForCompletion(
          script.command,
          completionShell,
          completionSentinel(completionToken),
          observe === undefined,
        )
      : script.command;

    yield* openTerminal.pipe(
      Effect.mapError(
        (cause) =>
          new ProjectSetupScriptOperationError({
            ...errorContext,
            operation: "openTerminal",
            cause,
          }),
      ),
    );
    // Subscribe before writing so the sentinel cannot race past the listener.
    const observed = completionToken
      ? yield* observeTerminalCompletion({
          threadId: input.threadId,
          terminalId,
          sentinel: completionSentinel(completionToken),
          sentinelPattern: completionSentinelPattern(completionToken),
          echoedWrapperLines: commandLine.split("\r").filter((line) => line.length > 0),
          onOutputLine: observe?.onOutputLine,
        })
      : undefined;

    const completion = yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        if (trackSetup) {
          activeSetups++;
          const started = foregroundStarted;
          foregroundStarted = Deferred.makeUnsafe<void>();
          yield* Deferred.succeed(started, undefined);
        }
        const endSetup = Effect.gen(function* () {
          if (!trackSetup) return;
          const now = yield* Clock.currentTimeMillis;
          activeSetups--;
          if (activeSetups === 0) lastSetupEndedAt = now;
        });
        yield* restore(
          terminalManager.write({
            threadId: input.threadId,
            terminalId,
            data: `${commandLine}\r`,
          }),
        ).pipe(
          Effect.mapError(
            (cause) =>
              new ProjectSetupScriptOperationError({
                ...errorContext,
                operation: "writeCommand",
                cause,
              }),
          ),
          Effect.onError(() =>
            endSetup.pipe(Effect.andThen(Effect.sync(() => observed?.unsubscribe()))),
          ),
        );
        if (observed === undefined) return undefined;

        // Track completion even if the caller does not wait. An observed, successful
        // setup keeps its history and closes the terminal only after the prompt returns.
        const finalized = yield* Deferred.make<ProjectSetupScriptCompletion>();
        yield* observed.result.pipe(
          Effect.ensuring(endSetup),
          Effect.tap(({ exitCode }) =>
            observe && exitCode === 0
              ? observed.waitForPrompt.pipe(
                  Effect.andThen(() =>
                    terminalManager.closeIdle({ threadId: input.threadId, terminalId }),
                  ),
                )
              : Effect.void,
          ),
          Effect.tap((result) => Deferred.succeed(finalized, result)),
          Effect.ensuring(Effect.sync(observed.unsubscribe)),
          Effect.interruptible,
          Effect.forkIn(scope),
        );
        // Prompt redraw and terminal history persistence can finish independently.
        return observe
          ? trackSetup && input.subagentWorktree
            ? observed.result
            : Deferred.await(finalized)
          : undefined;
      }),
    );

    return {
      status: "started",
      scriptId: script.id,
      scriptName: script.name,
      scriptCommand: script.command,
      terminalId,
      cwd,
      async: script.async !== false,
      ...(completion ? { completion } : {}),
    } as const;
  });

  return ProjectSetupScriptRunner.of({ runForThread, whenIdle });
});

export const layer = Layer.effect(ProjectSetupScriptRunner, make);
