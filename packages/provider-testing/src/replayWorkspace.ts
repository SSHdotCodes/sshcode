import * as NodeServices from "@effect/platform-node/NodeServices";
import { preparedRepos } from "@t3tools/shared/testing/preparedRepos";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

class ReplayFixtureGitCommandError extends Schema.TaggedError<ReplayFixtureGitCommandError>()(
  "ReplayFixtureGitCommandError",
  {
    command: Schema.String,
    exitCode: Schema.Number,
  },
) {
  override get message(): string {
    return `${this.command} failed with exit ${this.exitCode}.`;
  }
}

function runGit(
  cwd: string,
  args: ReadonlyArray<string>,
): Effect.Effect<
  void,
  ReplayFixtureGitCommandError | PlatformError.PlatformError,
  ChildProcessSpawner.ChildProcessSpawner
> {
  return Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    // Pinned to this temp repo: a GIT_DIR inherited from a hook or worktree once sent these
    // commands to the real checkout and set its commit identity to the test's (11-25).
    const exitCode = yield* spawner.exitCode(
      ChildProcess.make("git", args, {
        cwd,
        env: { GIT_DIR: `${cwd}/.git`, GIT_WORK_TREE: cwd },
        extendEnv: true,
      }),
    );
    if (Number(exitCode) !== 0) {
      return yield* new ReplayFixtureGitCommandError({
        command: `git ${args.join(" ")}`,
        exitCode: Number(exitCode),
      });
    }
  });
}

/** Workspace-relative path to file contents, committed with the initial README. */
export type ReplayWorkspaceFiles = Readonly<Record<string, string>>;

const initWorkspace = Effect.fnUntraced(function* (
  cwd: string,
  fixtureName: string,
  files: ReplayWorkspaceFiles = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* runGit(cwd, ["init"]);
  yield* fs.writeFileString(
    path.join(cwd, ".git/config"),
    '[user]\n\tname = "SSHCode Test"\n\temail = t3code-test@example.com\n',
    { flag: "a" },
  );
  yield* fs.writeFileString(path.join(cwd, "README.md"), `# ${fixtureName}\n`);
  for (const [relativePath, contents] of Object.entries(files)) {
    const filePath = path.join(cwd, relativePath);
    yield* fs.makeDirectory(path.dirname(filePath), { recursive: true });
    yield* fs.writeFileString(filePath, contents);
  }
  yield* runGit(cwd, ["add", "README.md", ...Object.keys(files)]);
  yield* runGit(cwd, ["commit", "-m", "initial"]);
});

// By name, because two workspaces of different names must not start at the same commit.
const plainWorkspaces = new Map<string, ReturnType<typeof preparePlainWorkspace>>();
const preparePlainWorkspace = (fixtureName: string) =>
  preparedRepos((cwd) => initWorkspace(cwd, fixtureName));
const initPlainWorkspace = (cwd: string, fixtureName: string) => {
  const init = plainWorkspaces.get(fixtureName) ?? preparePlainWorkspace(fixtureName);
  plainWorkspaces.set(fixtureName, init);
  return init(cwd);
};

const makeCheckpointWorkspaceEffect = Effect.fn("makeCheckpointWorkspace")(function* (
  fixtureName: string,
  files?: ReplayWorkspaceFiles,
) {
  const fs = yield* FileSystem.FileSystem;
  const cwd = yield* fs.makeTempDirectory({
    prefix: `t3-orchestrator-v2-${fixtureName}-`,
  });
  yield* files === undefined
    ? initPlainWorkspace(cwd, fixtureName)
    : initWorkspace(cwd, fixtureName, files);
  return cwd;
});

const removeCheckpointWorkspaceEffect = Effect.fn("removeCheckpointWorkspace")(function* (
  cwd: string,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.remove(cwd, { recursive: true });
});

export const checkpointWorkspace = (fixtureName: string, files?: ReplayWorkspaceFiles) =>
  Effect.acquireRelease(makeCheckpointWorkspaceEffect(fixtureName, files), (cwd) =>
    removeCheckpointWorkspaceEffect(cwd).pipe(Effect.orDie),
  ).pipe(Effect.provide(NodeServices.layer));

export async function makeCheckpointWorkspace(
  fixtureName: string,
  files?: ReplayWorkspaceFiles,
): Promise<string> {
  return await Effect.runPromise(
    makeCheckpointWorkspaceEffect(fixtureName, files).pipe(Effect.provide(NodeServices.layer)),
  );
}
