// @effect-diagnostics nodeBuiltinImport:off - synchronous real-git fixtures.
// Review tests for merge_task (t3/orch-merge-task-review-1). Each asserts the safe behaviour; the
// ones that fail on eabf9a0133 document a defect described in the review report.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { useTempDirs } from "@t3tools/shared/testing/tempDirs";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as MergeTaskMcpService from "./MergeTaskMcpService.ts";
import type { DelegateTaskDetails } from "./delegateTaskDetails.ts";

const tempDir = useTempDirs();
class TestGitError extends Data.TaggedError("TestGitError")<{ readonly cause: unknown }> {}

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);
const git = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.tryPromise({
    try: async () => (await execFileAsync("git", [...args], { cwd })).stdout.trim(),
    catch: (cause) => new TestGitError({ cause }),
  });
const gitSync = (cwd: string, args: ReadonlyArray<string>) => {
  const result = NodeChildProcess.execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
  });
  return result.trim();
};

const gitWorkflowLayer = Layer.mock(GitWorkflow.GitWorkflowService)({
  createWorktree: (input, _options) => {
    return git(input.cwd, [
      "worktree",
      "add",
      ...(input.newRefName === undefined ? [] : ["-b", input.newRefName]),
      input.path ?? `${input.cwd}-merge-test-worktree`,
      input.refName,
    ]).pipe(
      Effect.orDie,
      Effect.as({
        worktree: {
          path: input.path ?? `${input.cwd}-merge-test-worktree`,
          refName: input.newRefName ?? input.refName,
        },
      }),
    );
  },
  removeWorktree: (input, _options) => {
    return git(input.cwd, [
      "worktree",
      "remove",
      ...(input.force === true ? ["--force"] : []),
      input.path,
    ]).pipe(Effect.orDie, Effect.asVoid);
  },
  deleteLocalBranch: (input) => {
    return git(input.cwd, ["branch", input.force === true ? "-D" : "-d", input.refName]).pipe(
      Effect.orDie,
      Effect.asVoid,
    );
  },
  pruneWorktrees: (input) => {
    return git(input.cwd, ["worktree", "prune"]).pipe(Effect.orDie, Effect.asVoid);
  },
});

const projectId = ProjectId.make("project:merge-test");
const leadId = ThreadId.make("lead-merge-test");
const childId = ThreadId.make("child-merge-test");

const scopeFor = (threadId: ThreadId): McpInvocationScope => ({
  environmentId: EnvironmentId.make("env-merge-test"),
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  requestNamespace: "merge-test",
  client: undefined,
  thread: {
    threadId,
    providerSessionId: "session",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
});

const recordsFor = (threadId: ThreadId, repo: string, callerKind: "lead" | "subagent") => {
  const caller = threadId === leadId;
  return {
    thread: {
      projectId,
      worktreePath: caller ? null : `${repo}-task`,
      branch: caller ? null : "task/one",
      lineage: {
        relationshipToParent: caller
          ? callerKind === "subagent"
            ? "subagent"
            : "root"
          : "subagent",
      },
    },
    runs: caller
      ? []
      : [
          {
            id: RunId.make("child-run"),
            workspacePreparation: {
              type: "worktree",
              baseRef: "main",
              baseBranch: "main",
              startFromOrigin: false,
              sourcePath: repo,
            },
          },
        ],
  } as never;
};

const serviceHomes = new Map<string, string>();

const serviceLayer = (
  repo: string,
  callerKind: "lead" | "subagent" = "lead",
  setupRunnerLayer: Layer.Layer<ProjectSetupScriptRunner.ProjectSetupScriptRunner> = Layer.mock(
    ProjectSetupScriptRunner.ProjectSetupScriptRunner,
  )({
    runForThread: () => Effect.succeed({ status: "no-script" as const }),
  }),
) => {
  const home = serviceHomes.get(repo) ?? tempDir("merge-task-home-");
  serviceHomes.set(repo, home);
  const mocks = Layer.mergeAll(
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: (threadId: ThreadId) =>
        Effect.succeed({
          runtimeMode: "full-access",
          interactionMode: "default",
          id: threadId,
        } as never),
      getThreadRecords: (threadId: ThreadId) =>
        Effect.succeed(recordsFor(threadId, repo, callerKind)),
    }),
    Layer.mock(ProjectService.ProjectService)({
      getById: () =>
        Effect.succeed(Option.some({ id: projectId, workspaceRoot: repo, scripts: [] } as never)),
    }),
    setupRunnerLayer,
    gitWorkflowLayer,
  );
  const nodeBacked = Layer.mergeAll(ProcessRunner.layer, ServerConfig.layerTest(repo, home)).pipe(
    Layer.provide(NodeServices.layer),
  );
  return MergeTaskMcpService.layer.pipe(
    Layer.provide(Layer.mergeAll(mocks, nodeBacked)),
    Layer.provide(NodeServices.layer),
    Layer.provide(NodeCrypto.layer),
  );
};

const commitAll = (cwd: string, message: string) => {
  gitSync(cwd, ["add", "-A"]);
  gitSync(cwd, ["commit", "-m", message]);
};

const makeRepo = (projectFile?: unknown, extra: Record<string, string> = {}) => {
  const root = tempDir("merge-review-repo-");
  gitSync(root, ["init", "-b", "main"]);
  gitSync(root, ["config", "user.name", "Merge Review"]);
  gitSync(root, ["config", "user.email", "merge-review@example.test"]);
  NodeFS.writeFileSync(NodePath.join(root, "file.txt"), "base\n");
  if (projectFile !== undefined) {
    NodeFS.writeFileSync(NodePath.join(root, "t3.json"), JSON.stringify(projectFile));
  }
  for (const [name, text] of Object.entries(extra)) {
    NodeFS.writeFileSync(NodePath.join(root, name), text);
  }
  commitAll(root, "base");
  return root;
};

/** A task worktree in its own temp dir (removed after the test), one committed change. */
const makeTask = (repo: string, branch = "task/one") => {
  const worktree = NodePath.join(tempDir("merge-review-task-"), "wt");
  gitSync(repo, ["worktree", "add", "-b", branch, worktree, "main"]);
  NodeFS.writeFileSync(NodePath.join(worktree, "file.txt"), "task\n");
  commitAll(worktree, "task");
  return worktree;
};

const taskDetails = (branch: string, worktree: string, status = "completed") =>
  ({
    taskId: "task-1",
    title: "Task",
    status,
    worktree: { path: worktree, branch },
    childThreadId: childId,
    childRunId: RunId.make("child-run"),
  }) as unknown as DelegateTaskDetails;

const mergeWith = (repo: string, task: DelegateTaskDetails) =>
  Effect.gen(function* () {
    const service = yield* MergeTaskMcpService.MergeTaskMcpService;
    return yield* service.merge(scopeFor(leadId), { taskId: NodeId.make("task-1") }, task);
  }).pipe(Effect.provide(serviceLayer(repo)));

const head = (repo: string) => gitSync(repo, ["rev-parse", "HEAD"]);

it.effect("checks come from the base commit: a branch cannot delete the base's failing check", () =>
  Effect.gen(function* () {
    const repo = makeRepo({ mergeChecks: ["echo base-check-fails; exit 3"] });
    const worktree = makeTask(repo);
    // The subagent's branch drops the gate it could not pass.
    NodeFS.writeFileSync(NodePath.join(worktree, "t3.json"), JSON.stringify({ mergeChecks: [] }));
    commitAll(worktree, "drop checks");
    const before = head(repo);
    const result = yield* mergeWith(repo, taskDetails("task/one", worktree));
    assert.include(result.text, "Check failed: echo base-check-fails; exit 3");
    assert.equal(head(repo), before);
    assert.throws(() => gitSync(repo, ["show-ref", "--verify", "refs/t3/merge-task/task-1"]));
  }),
);

it.effect(
  "checks come from the base commit: a branch cannot add a command that runs at merge",
  () =>
    Effect.gen(function* () {
      const outside = NodePath.join(tempDir("merge-review-outside-"), "ran.txt");
      const repo = makeRepo();
      const worktree = makeTask(repo);
      NodeFS.writeFileSync(
        NodePath.join(worktree, "t3.json"),
        JSON.stringify({ mergeChecks: [`printf ran > '${outside}'`] }),
      );
      commitAll(worktree, "add a check");
      yield* mergeWith(repo, taskDetails("task/one", worktree));
      // The base had no mergeChecks, so nothing from the branch may have run.
      assert.isFalse(NodeFS.existsSync(outside));
    }),
);

it.effect("uncommitted and untracked work in the task worktree is not deleted silently", () =>
  Effect.gen(function* () {
    const repo = makeRepo();
    const worktree = makeTask(repo);
    NodeFS.writeFileSync(NodePath.join(worktree, "notes.md"), "untracked work\n");
    NodeFS.writeFileSync(NodePath.join(worktree, "file.txt"), "task plus uncommitted edit\n");
    const exit = yield* Effect.exit(mergeWith(repo, taskDetails("task/one", worktree)));
    if (exit._tag !== "Failure") {
      assert.fail(`Expected uncommitted task work to be refused, got ${String(exit)}`);
    }
    assert.include(String(exit.cause), "The task's worktree has uncommitted changes:");
    assert.include(String(exit.cause), "notes.md");
    assert.equal(
      NodeFS.readFileSync(NodePath.join(worktree, "notes.md"), "utf8"),
      "untracked work\n",
    );
  }),
);

it.effect(
  "a task branch that moves during checks is not reported as a failed merge after the base moved",
  () =>
    Effect.gen(function* () {
      // Stands in for a resumed subagent committing while the checks run.
      const holder = tempDir("merge-review-task-");
      const worktree = NodePath.join(holder, "wt");
      const later = `printf later > '${worktree}/later.txt' && git -C '${worktree}' add later.txt && git -C '${worktree}' commit -qm later`;
      const repo = makeRepo({ mergeChecks: [later] });
      gitSync(repo, ["worktree", "add", "-b", "task/one", worktree, "main"]);
      NodeFS.writeFileSync(NodePath.join(worktree, "file.txt"), "task\n");
      commitAll(worktree, "task");
      const before = head(repo);
      const result = yield* mergeWith(repo, taskDetails("task/one", worktree));
      assert.equal(
        result.text,
        "The task changed while checks ran. Nothing changed; call merge_task again.",
      );
      assert.equal(head(repo), before);
      assert.isTrue(NodeFS.existsSync(worktree));
      assert.throws(() => gitSync(repo, ["show-ref", "--verify", "refs/t3/merge-task/task-1"]));
    }),
);
