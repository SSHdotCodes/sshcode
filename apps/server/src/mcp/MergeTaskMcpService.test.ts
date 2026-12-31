// @effect-diagnostics nodeBuiltinImport:off - synchronous real-git fixtures.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it as one } from "@effect/vitest";
import {
  EnvironmentId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { useTempDirs } from "@t3tools/shared/testing/tempDirs";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import type { ProjectionRecordFilter } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as MergeTaskMcpService from "./MergeTaskMcpService.ts";
import type { DelegateTaskDetails } from "./delegateTaskDetails.ts";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";
import { sideBySide } from "../testUtils/sideBySide.ts";

const it = sideBySide(one);

const tempDir = useTempDirs({ sideBySide: true });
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

const recordsFor = (
  threadId: ThreadId,
  repo: string,
  callerKind: "lead" | "subagent",
  followUp = false,
) => {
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
          ...(followUp ? [{ id: RunId.make("review-follow-up"), status: "completed" }] : []),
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
  followUp = false,
  getThreadRecords: (threadId: ThreadId, filter?: ProjectionRecordFilter) => never = (threadId) =>
    recordsFor(threadId, repo, callerKind, followUp),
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
      getThreadRecords: (threadId, _fields, filter) =>
        Effect.succeed(getThreadRecords(threadId, filter)),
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

const makeRepo = (checks: ReadonlyArray<string> = []) => {
  const root = tempDir("merge-task-repo-");
  gitSync(root, ["init", "-b", "main"]);
  gitSync(root, ["config", "user.name", "Merge Test"]);
  gitSync(root, ["config", "user.email", "merge@example.test"]);
  NodeFS.writeFileSync(NodePath.join(root, "file.txt"), "base\n");
  if (checks.length > 0) {
    NodeFS.writeFileSync(NodePath.join(root, "t3.json"), JSON.stringify({ mergeChecks: checks }));
  }
  gitSync(root, ["add", "."]);
  gitSync(root, ["commit", "-m", "base"]);
  return root;
};

const makeTask = (repo: string, branch = "task/one", edit = "task\n") => {
  const worktree = NodePath.join(tempDir("merge-task-task-"), "wt");
  gitSync(repo, ["worktree", "add", "-b", branch, worktree, "main"]);
  NodeFS.writeFileSync(NodePath.join(worktree, "file.txt"), edit);
  gitSync(worktree, ["add", "."]);
  gitSync(worktree, ["commit", "-m", "task"]);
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

const mergeWith = (
  repo: string,
  task: DelegateTaskDetails,
  callerKind: "lead" | "subagent" = "lead",
) =>
  Effect.gen(function* () {
    const service = yield* MergeTaskMcpService.MergeTaskMcpService;
    return yield* service.merge(
      scopeFor(callerKind === "lead" ? leadId : childId),
      { taskId: NodeId.make("task-1") },
      task,
    );
  }).pipe(Effect.provide(serviceLayer(repo, callerKind)));

const noTempMergeWorktrees = (repo: string) =>
  !NodeFS.existsSync(NodePath.join(serviceHomes.get(repo) ?? "", "worktrees")) ||
  NodeFS.readdirSync(NodePath.join(serviceHomes.get(repo) ?? "", "worktrees")).every(
    (name) => !name.startsWith(".merge-task-"),
  );

it.effect(
  "clean merge with passing checks writes the ref and returns the exact apply command",
  () =>
    Effect.gen(function* () {
      const repo = makeRepo(["printf check-ok"]);
      const worktree = makeTask(repo);
      const baseBefore = gitSync(repo, ["rev-parse", "main"]);
      const taskBefore = gitSync(repo, ["rev-parse", "task/one"]);
      const result = yield* mergeWith(repo, taskDetails("task/one", worktree));
      const mergeId = gitSync(repo, ["rev-parse", "refs/t3/merge-task/task-1"]);
      assert.equal(
        result.text,
        `Validated. To apply: git -C '${repo}' merge --ff-only ${mergeId}\nBase: ${baseBefore}\nTask: ${taskBefore}\nMerge: ${mergeId}`,
      );
      assert.equal(NodeFS.readFileSync(NodePath.join(repo, "file.txt"), "utf8"), "base\n");
      assert.isTrue(NodeFS.existsSync(worktree));
      assert.equal(gitSync(repo, ["rev-parse", "refs/heads/task/one"]), taskBefore);
      assert.isTrue(noTempMergeWorktrees(repo));
      gitSync(repo, ["merge", "--ff-only", mergeId]);
      assert.equal(NodeFS.readFileSync(NodePath.join(repo, "file.txt"), "utf8"), "task\n");
      NodeFS.writeFileSync(NodePath.join(worktree, "second.txt"), "second\n");
      gitSync(worktree, ["add", "second.txt"]);
      gitSync(worktree, ["commit", "-m", "second task change"]);
      const second = yield* mergeWith(repo, taskDetails("task/one", worktree));
      const secondMergeId = gitSync(repo, ["rev-parse", "refs/t3/merge-task/task-1"]);
      assert.match(second.text, /^Validated\. To apply: /u);
      assert.notEqual(secondMergeId, mergeId);
      assert.include(second.text, `Merge: ${secondMergeId}`);
    }),
);

it.effect("a task that is already merged says so without running its checks again", () =>
  Effect.gen(function* () {
    const ran = NodePath.join(tempDir("merge-task-ran-"), "ran.txt");
    const repo = makeRepo([`printf x >> '${ran}'`]);
    const worktree = makeTask(repo);
    yield* mergeWith(repo, taskDetails("task/one", worktree));
    gitSync(repo, ["merge", "--ff-only", "refs/t3/merge-task/task-1"]);
    const again = yield* mergeWith(repo, taskDetails("task/one", worktree));
    assert.equal(again.text, "main already has every commit of task/one. Nothing to merge.");
    assert.equal(NodeFS.readFileSync(ran, "utf8"), "x");
    assert.isTrue(noTempMergeWorktrees(repo));

    // Newer work on the same branch is a merge of its own.
    NodeFS.writeFileSync(NodePath.join(worktree, "second.txt"), "second\n");
    gitSync(worktree, ["add", "second.txt"]);
    gitSync(worktree, ["commit", "-m", "second task change"]);
    const newer = yield* mergeWith(repo, taskDetails("task/one", worktree));
    assert.match(newer.text, /^Validated\. To apply: /u);
  }),
);

it.effect("a task whose finished worktree was cleaned up merges from its branch", () =>
  Effect.gen(function* () {
    const repo = makeRepo();
    const worktree = makeTask(repo);
    const taskCommit = gitSync(repo, ["rev-parse", "task/one"]);
    gitSync(repo, ["worktree", "remove", worktree]);
    const result = yield* mergeWith(repo, taskDetails("task/one", worktree));
    assert.match(result.text, /^Validated\. To apply: /u);
    assert.include(result.text, `Task: ${taskCommit}`);
    gitSync(repo, [
      "merge",
      "--ff-only",
      gitSync(repo, ["rev-parse", "refs/t3/merge-task/task-1"]),
    ]);
    assert.equal(NodeFS.readFileSync(NodePath.join(repo, "file.txt"), "utf8"), "task\n");
  }),
);

it.effect("waits for a clean-up that has the task's worktree in its hands", () =>
  Effect.gen(function* () {
    const repo = makeRepo();
    const worktree = makeTask(repo);
    const merged = yield* withWorkspaceLease(
      worktree,
      Effect.gen(function* () {
        gitSync(repo, ["worktree", "move", worktree, `${worktree}-moved`]);
        const merge = yield* mergeWith(repo, taskDetails("task/one", worktree)).pipe(
          Effect.result,
          Effect.forkScoped({ startImmediately: true }),
        );
        // A merge that did not wait is long done by then.
        yield* Effect.raceFirst(
          Fiber.await(merge),
          Effect.promise(() => NodeTimersPromises.setTimeout(3000)),
        );
        NodeFS.writeFileSync(NodePath.join(`${worktree}-moved`, "late.txt"), "late\n");
        gitSync(repo, ["worktree", "move", `${worktree}-moved`, worktree]);
        return merge;
      }),
    );
    const result = yield* Fiber.join(merged);
    assert.isTrue(Result.isFailure(result));
    if (Result.isFailure(result)) assert.include(result.failure.message, "late.txt");
  }).pipe(Effect.scoped),
);

it.effect("conflict changes nothing", () =>
  Effect.gen(function* () {
    const repo = makeRepo();
    const worktree = makeTask(repo);
    NodeFS.writeFileSync(NodePath.join(repo, "file.txt"), "base edit\n");
    gitSync(repo, ["add", "."]);
    gitSync(repo, ["commit", "-m", "conflicting base"]);
    const before = gitSync(repo, ["rev-parse", "HEAD"]);
    const result = yield* mergeWith(repo, taskDetails("task/one", worktree));
    assert.equal(
      result.text,
      `Merge conflict in: file.txt. Nothing changed.\nRun git -C '${repo}' merge 'refs/heads/task/one'`,
    );
    assert.equal(gitSync(repo, ["rev-parse", "HEAD"]), before);
    assert.isTrue(NodeFS.existsSync(worktree));
    assert.isTrue(noTempMergeWorktrees(repo));
  }),
);

it.effect("the conflict command merges the task branch even when a tag has its name", () =>
  Effect.gen(function* () {
    const repo = makeRepo();
    const worktree = makeTask(repo);
    const tip = gitSync(worktree, ["rev-parse", "HEAD"]);
    gitSync(repo, ["tag", "task/one"]);
    NodeFS.writeFileSync(NodePath.join(repo, "file.txt"), "different\n");
    gitSync(repo, ["commit", "-am", "edit the same line"]);
    const result = yield* mergeWith(repo, taskDetails("task/one", worktree));
    const command = result.text.match(/git -C .+$/u)?.[0];
    assert.isDefined(command);
    const pasted = NodeChildProcess.spawnSync("/bin/sh", ["-c", command!], { cwd: repo });
    assert.equal(pasted.status, 1);
    assert.equal(gitSync(repo, ["rev-parse", "MERGE_HEAD"]), tip);
    assert.equal(gitSync(repo, ["diff", "--name-only", "--diff-filter=U"]), "file.txt");
  }),
);

it.effect("a merge without checks needs no checkout of the repository", () =>
  Effect.gen(function* () {
    const repo = makeRepo();
    const worktree = makeTask(repo);
    // Git runs this filter for every file.txt it writes into a checkout.
    const written = NodePath.join(tempDir("merge-checkouts-"), "written");
    gitSync(repo, ["config", "filter.note.smudge", `echo x >> '${written}'; cat`]);
    NodeFS.writeFileSync(NodePath.join(repo, ".git/info/attributes"), "file.txt filter=note\n");
    const result = yield* mergeWith(repo, taskDetails("task/one", worktree));
    assert.match(result.text, /^Validated\. To apply: /u);
    assert.isFalse(NodeFS.existsSync(written));
    const merge = gitSync(repo, ["rev-parse", "refs/t3/merge-task/task-1"]);
    assert.equal(gitSync(repo, ["show", `${merge}:file.txt`]), "task");
    assert.equal(
      gitSync(repo, ["log", "-1", "--format=%P%n%an%n%s", merge]),
      `${gitSync(repo, ["rev-parse", "main"])} ${gitSync(repo, ["rev-parse", "task/one"])}\nMerge Test\nMerge task task-1`,
    );
  }),
);

it.effect("a task that committed nothing is not reported as validated", () =>
  Effect.gen(function* () {
    const repo = makeRepo();
    const worktree = NodePath.join(tempDir("merge-task-task-"), "wt");
    gitSync(repo, ["worktree", "add", "-b", "task/one", worktree, "main"]);
    const result = yield* mergeWith(repo, taskDetails("task/one", worktree));
    assert.equal(result.text, "main already has every commit of task/one. Nothing to merge.");
    assert.throws(() => gitSync(repo, ["show-ref", "--verify", "refs/t3/merge-task/task-1"]));
  }),
);

it.effect("several tasks merge in one call, checked once, and the rest are named with why", () =>
  Effect.gen(function* () {
    const ran = NodePath.join(tempDir("merge-checks-"), "ran");
    const repo = makeRepo([`echo ran >> '${ran}'`]);
    const taskOn = (name: string, file: string, text: string) => {
      const worktree = NodePath.join(tempDir("merge-task-task-"), "wt");
      gitSync(repo, ["worktree", "add", "-b", `task/${name}`, worktree, "main"]);
      NodeFS.writeFileSync(NodePath.join(worktree, file), text);
      gitSync(worktree, ["add", "."]);
      gitSync(worktree, ["commit", "-m", name]);
      return taskDetails(`task/${name}`, worktree);
    };
    const one = taskOn("one", "one.txt", "one\n");
    const clash = taskOn("clash", "one.txt", "another one\n");
    const two = taskOn("two", "two.txt", "two\n");
    const dirty = taskOn("dirty", "dirty.txt", "dirty\n");
    NodeFS.writeFileSync(NodePath.join(dirty.worktree!.path, "late.txt"), "late\n");
    const running = { ...taskOn("running", "running.txt", "running\n"), status: "running" };
    const before = gitSync(repo, ["rev-parse", "main"]);
    const result = yield* Effect.gen(function* () {
      const service = yield* MergeTaskMcpService.MergeTaskMcpService;
      return yield* service.mergeSeveral(
        scopeFor(leadId),
        {},
        Object.entries({ one, clash, two, dirty, running }).map(([taskId, task]) => ({
          taskId: NodeId.make(taskId),
          task: Result.succeed(task as DelegateTaskDetails),
        })),
      );
    }).pipe(Effect.provide(serviceLayer(repo)));
    const merge = gitSync(repo, ["rev-parse", "refs/t3/merge-task/two"]);
    assert.equal(
      result.text,
      [
        `Validated. To apply: git -C '${repo}' merge --ff-only ${merge}`,
        `Base: ${before}`,
        "Tasks: one, two",
        `Merge: ${merge}`,
        "Left out:",
        "running: The task is still running. Merge it once its result arrives.",
        `dirty: The task's worktree has uncommitted changes:\nlate.txt\nCommit them in ${dirty.worktree!.path} or ask the task to.`,
        "clash: Merge conflict in: one.txt.",
      ].join("\n"),
    );
    assert.equal(NodeFS.readFileSync(ran, "utf8"), "ran\n");
    assert.equal(gitSync(repo, ["rev-parse", "main"]), before);
    gitSync(repo, ["merge", "--ff-only", merge]);
    assert.equal(NodeFS.readFileSync(NodePath.join(repo, "one.txt"), "utf8"), "one\n");
    assert.equal(NodeFS.readFileSync(NodePath.join(repo, "two.txt"), "utf8"), "two\n");
    assert.isTrue(noTempMergeWorktrees(repo));
  }),
);

it.effect("overlapping merges name only the skipped tasks from their own call", () =>
  Effect.gen(function* () {
    const repo = makeRepo();
    const ready = taskDetails("task/one", makeTask(repo));
    const answers = yield* Effect.gen(function* () {
      const service = yield* MergeTaskMcpService.MergeTaskMcpService;
      return yield* Effect.forEach(
        ["draft", "index"],
        (id) =>
          service.mergeSeveral(scopeFor(leadId), {}, [
            { taskId: NodeId.make("one"), task: Result.succeed(ready) },
            { taskId: NodeId.make(id), task: Result.succeed({ ...ready, status: "running" }) },
          ]),
        { concurrency: 2 },
      );
    }).pipe(Effect.provide(serviceLayer(repo)));
    assert.include(answers[0]!.text, "Left out:\ndraft:");
    assert.notInclude(answers[0]!.text, "index:");
    assert.include(answers[1]!.text, "Left out:\nindex:");
    assert.notInclude(answers[1]!.text, "draft:");
  }),
);

it.effect("failing check changes nothing and leaves the task worktree", () =>
  Effect.gen(function* () {
    const repo = makeRepo(["echo final-output; exit 7"]);
    const worktree = makeTask(repo);
    const before = gitSync(repo, ["rev-parse", "HEAD"]);
    const result = yield* mergeWith(repo, taskDetails("task/one", worktree));
    assert.match(
      result.text,
      /^Check failed: echo final-output; exit 7\nfinal-output\n?exited 7\. Nothing changed\.$/u,
    );
    assert.equal(gitSync(repo, ["rev-parse", "HEAD"]), before);
    assert.isTrue(NodeFS.existsSync(worktree));
    assert.isTrue(noTempMergeWorktrees(repo));
  }),
);

it.effect("base moving during checks reports the base moved and changes nothing", () =>
  Effect.gen(function* () {
    const repo = makeRepo();
    const move = `printf moved > '${repo}/moved.txt' && git -C '${repo}' add moved.txt && git -C '${repo}' commit -m moved`;
    NodeFS.writeFileSync(NodePath.join(repo, "t3.json"), JSON.stringify({ mergeChecks: [move] }));
    gitSync(repo, ["add", "t3.json"]);
    gitSync(repo, ["commit", "-m", "checks"]);
    const worktree = makeTask(repo);
    const before = gitSync(repo, ["rev-parse", "HEAD"]);
    const result = yield* mergeWith(repo, taskDetails("task/one", worktree));
    assert.equal(result.text, "The base moved. Nothing changed; call merge_task again.");
    assert.throws(() => gitSync(repo, ["show-ref", "--verify", "refs/t3/merge-task/task-1"]));
    assert.notEqual(gitSync(repo, ["rev-parse", "HEAD"]), before);
    assert.equal(NodeFS.readFileSync(NodePath.join(repo, "file.txt"), "utf8"), "base\n");
    assert.isTrue(NodeFS.existsSync(worktree));
    assert.isTrue(noTempMergeWorktrees(repo));
  }),
);

it.effect("running task is refused", () =>
  Effect.gen(function* () {
    const repo = makeRepo();
    const worktree = makeTask(repo);
    const exit = yield* Effect.exit(mergeWith(repo, taskDetails("task/one", worktree, "running")));
    assert.isTrue(exit._tag === "Failure" && String(exit.cause).includes("still running"));
  }),
);

it.effect("the apply command follows a base branch moved to another checkout during checks", () =>
  Effect.gen(function* () {
    const repo = makeRepo([
      'git -C "$T3CODE_PROJECT_ROOT" switch -c other && git -C "$T3CODE_PROJECT_ROOT" worktree add "$T3CODE_PROJECT_ROOT/target" main',
    ]);
    const original = gitSync(repo, ["rev-parse", "HEAD"]);
    const worktree = makeTask(repo);
    const result = yield* mergeWith(repo, taskDetails("task/one", worktree));
    assert.match(result.text, /^Validated\. To apply: /u);
    const command = result.text.split("\n")[0]!.replace(/^Validated\. To apply: /u, "");
    NodeChildProcess.execFileSync("/bin/sh", ["-c", command], { cwd: repo });
    assert.equal(gitSync(repo, ["rev-parse", "other"]), original);
    assert.equal(
      gitSync(repo, ["rev-parse", "main"]),
      gitSync(repo, ["rev-parse", "refs/t3/merge-task/task-1"]),
    );
  }),
);

it.effect("base branch without a checkout returns the fallback apply instruction", () =>
  Effect.gen(function* () {
    const repo = makeRepo();
    const worktree = makeTask(repo);
    gitSync(repo, ["checkout", "-b", "other"]);
    const result = yield* mergeWith(repo, taskDetails("task/one", worktree));
    const mergeId = gitSync(repo, ["rev-parse", "refs/t3/merge-task/task-1"]);
    assert.match(
      result.text,
      new RegExp(
        `^The base branch main is not checked out anywhere; check it out, then: git merge --ff-only ${mergeId}`,
      ),
    );
  }),
);

it.effect("two merges into one repository serialize in request order", () =>
  Effect.gen(function* () {
    const order = NodePath.join(tempDir("merge-order-"), "order.txt");
    const repo = makeRepo([`sh -c "echo start >> '${order}'; sleep 0.05; echo end >> '${order}'"`]);
    // Give each branch its own marker check by rewriting t3.json in the task worktree.
    const first = makeTask(repo, "task/one", "one\n");
    NodeFS.writeFileSync(NodePath.join(first, "other.txt"), "first\n");
    gitSync(first, ["add", "other.txt"]);
    gitSync(first, ["commit", "-m", "first extra"]);
    const second = NodePath.join(tempDir("merge-task-task-two-"), "wt");
    gitSync(repo, ["worktree", "add", "-b", "task/two", second, "main"]);
    NodeFS.writeFileSync(NodePath.join(second, "second.txt"), "second\n");
    gitSync(second, ["add", "."]);
    gitSync(second, ["commit", "-m", "second"]);
    // Both requests share one service instance, as they do in the server; separate layers would
    // each have their own repository lock and could not test production serialization.
    const results = yield* Effect.gen(function* () {
      const service = yield* MergeTaskMcpService.MergeTaskMcpService;
      const merge = (branch: string, worktree: string, taskId: string) =>
        service.merge(
          scopeFor(leadId),
          { taskId: NodeId.make(taskId) },
          taskDetails(branch, worktree),
        );
      return yield* Effect.all(
        [merge("task/one", first, "task-1"), merge("task/two", second, "task-2")],
        { concurrency: "unbounded" },
      );
    }).pipe(Effect.provide(serviceLayer(repo)));
    assert.isTrue(results.every((result) => result.text.startsWith("Validated. To apply: ")));
    assert.deepEqual(NodeFS.readFileSync(order, "utf8").trim().split(/\n/u), [
      "start",
      "end",
      "start",
      "end",
    ]);
    assert.isTrue(noTempMergeWorktrees(repo));
  }),
);

it.effect("subagent caller is refused before any merge work", () =>
  Effect.gen(function* () {
    const repo = makeRepo();
    const worktree = makeTask(repo);
    const before = gitSync(repo, ["rev-parse", "HEAD"]);
    const exit = yield* Effect.exit(mergeWith(repo, taskDetails("task/one", worktree), "subagent"));
    assert.isTrue(exit._tag === "Failure" && String(exit.cause).includes("lead chat"));
    assert.equal(gitSync(repo, ["rev-parse", "HEAD"]), before);
    assert.isTrue(NodeFS.existsSync(worktree));
    assert.isTrue(noTempMergeWorktrees(repo));
  }),
);

it.effect("runs the project setup script before merge checks", () =>
  Effect.gen(function* () {
    const repo = makeRepo();
    const proof = NodePath.join(repo, "setup-proof.txt");
    const projectFile = {
      scripts: [
        {
          name: "Setup",
          command: `printf setup-ok > '${proof}'`,
          runOnWorktreeCreate: true,
        },
      ],
      mergeChecks: [`grep setup-ok '${proof}'`],
    };
    NodeFS.writeFileSync(NodePath.join(repo, "t3.json"), JSON.stringify(projectFile));
    gitSync(repo, ["add", "t3.json"]);
    gitSync(repo, ["commit", "-m", "setup and checks"]);
    const worktree = makeTask(repo);
    const setupRunnerLayer = Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
      runForThread: (input) => {
        const decoded = JSON.parse(
          NodeFS.readFileSync(NodePath.join(input.worktreePath, "t3.json"), "utf8"),
        ) as { scripts?: Array<{ command: string; runOnWorktreeCreate?: boolean }> };
        const script = decoded.scripts?.find((candidate) => candidate.runOnWorktreeCreate === true);
        if (script === undefined) return Effect.succeed({ status: "no-script" as const });
        const completion = Effect.tryPromise({
          try: async () => {
            try {
              await execFileAsync("/bin/sh", ["-c", script.command], { cwd: input.worktreePath });
              return { exitCode: 0, durationMs: 0 };
            } catch (error) {
              return {
                exitCode:
                  typeof error === "object" && error !== null && "code" in error
                    ? Number(error.code)
                    : 1,
                durationMs: 0,
              };
            }
          },
          catch: (cause) => new TestGitError({ cause }),
        }).pipe(Effect.orDie);
        return Effect.succeed({
          status: "started" as const,
          scriptId: "setup",
          scriptName: "Setup",
          scriptCommand: script.command,
          terminalId: "setup-test",
          cwd: input.worktreePath,
          async: false,
          completion,
        });
      },
    });
    const result = yield* Effect.gen(function* () {
      const service = yield* MergeTaskMcpService.MergeTaskMcpService;
      return yield* service.merge(
        scopeFor(leadId),
        { taskId: NodeId.make("task-1") },
        taskDetails("task/one", worktree),
      );
    }).pipe(Effect.provide(serviceLayer(repo, "lead", setupRunnerLayer)));
    assert.match(result.text, /^Validated\. To apply: /u);
    assert.equal(NodeFS.readFileSync(proof, "utf8"), "setup-ok");
    assert.isTrue(noTempMergeWorktrees(repo));
  }),
);

it.effect("production-shaped task ids produce valid deterministic merge refs", () =>
  Effect.gen(function* () {
    const repo = makeRepo();
    const worktree = makeTask(repo);
    const taskId = NodeId.make("node:delegated-task:node:lead-command:abc123");
    const result = yield* Effect.gen(function* () {
      const service = yield* MergeTaskMcpService.MergeTaskMcpService;
      return yield* service.merge(scopeFor(leadId), { taskId }, taskDetails("task/one", worktree));
    }).pipe(Effect.provide(serviceLayer(repo)));
    assert.match(result.text, /^Validated\. To apply: /u);
    assert.equal(
      gitSync(repo, [
        "rev-parse",
        "refs/t3/merge-task/node%3Adelegated-task%3Anode%3Alead-command%3Aabc123",
      ]).length,
      40,
    );
  }),
);

it.effect("an invalid base t3.json refuses validation without writing a merge ref", () =>
  Effect.gen(function* () {
    const repo = makeRepo();
    NodeFS.writeFileSync(NodePath.join(repo, "t3.json"), "{not json");
    gitSync(repo, ["add", "t3.json"]);
    gitSync(repo, ["commit", "-m", "invalid project file"]);
    const worktree = makeTask(repo);
    const result = yield* mergeWith(repo, taskDetails("task/one", worktree));
    assert.equal(result.text, "Check failed: t3.json is invalid. Nothing changed.");
    assert.throws(() => gitSync(repo, ["show-ref", "--verify", "refs/t3/merge-task/task-1"]));
  }),
);

it.effect("a merge check refuses uncommitted submodule edits hidden by Git settings", () =>
  Effect.gen(function* () {
    const repo = makeRepo();
    const worktree = makeTask(repo);
    const library = makeRepo();
    gitSync(worktree, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      "--quiet",
      library,
      "lib",
    ]);
    gitSync(worktree, ["commit", "-m", "use library"]);
    gitSync(worktree, ["config", "submodule.lib.ignore", "all"]);
    const edited = NodePath.join(worktree, "lib", "file.txt");
    NodeFS.writeFileSync(edited, "only in the submodule");
    assert.equal(gitSync(worktree, ["status", "--porcelain"]), "");
    const result = yield* Effect.result(mergeWith(repo, taskDetails("task/one", worktree)));
    if (Result.isSuccess(result)) return assert.fail(result.success.text);
    assert.include(result.failure.message, "uncommitted changes:\nlib");
    assert.equal(NodeFS.readFileSync(edited, "utf8"), "only in the submodule");
    assert.equal(gitSync(repo, ["for-each-ref", "refs/t3/merge-task"]), "");
  }),
);

it.effect("uncommitted task paths preserve spaces and non-ASCII names", () =>
  Effect.gen(function* () {
    const repo = makeRepo();
    const worktree = makeTask(repo);
    NodeFS.writeFileSync(NodePath.join(worktree, "name with spaces.txt"), "draft\n");
    NodeFS.writeFileSync(NodePath.join(worktree, "héllo-.txt"), "draft\n");
    NodeFS.writeFileSync(NodePath.join(worktree, "bad\nname\u0085.txt"), "draft\n");
    const exit = yield* Effect.exit(mergeWith(repo, taskDetails("task/one", worktree)));
    if (exit._tag !== "Failure") assert.fail("Expected dirty task worktree to fail");
    const text = String(exit.cause);
    assert.include(text, "name with spaces.txt");
    assert.include(text, "héllo-.txt");
    assert.include(text, "bad?name?.txt");
    assert.notInclude(text, "bad\nname");
    assert.notInclude(text, String.raw`h\u00e9llo`);
  }),
);

it.effect("returned apply command works for a checkout path containing a single quote", () =>
  Effect.gen(function* () {
    const parent = tempDir("merge-quote-");
    const repo = NodePath.join(parent, "owner's repo");
    NodeFS.mkdirSync(repo);
    gitSync(repo, ["init", "-b", "main"]);
    gitSync(repo, ["config", "user.name", "Merge Test"]);
    gitSync(repo, ["config", "user.email", "merge@example.test"]);
    NodeFS.writeFileSync(NodePath.join(repo, "file.txt"), "base\n");
    gitSync(repo, ["add", "."]);
    gitSync(repo, ["commit", "-m", "base"]);
    const worktree = makeTask(repo);
    const result = yield* mergeWith(repo, taskDetails("task/one", worktree));
    const command = result.text.split("\n")[0]!.replace(/^Validated\. To apply: /u, "");
    assert.include(command, "owner'\\''s repo");
    const pasted = NodeChildProcess.spawnSync("/bin/sh", ["-c", command], { encoding: "utf8" });
    assert.equal(pasted.status, 0, `pasted command failed: ${command}\n${pasted.stderr}`);
  }),
);

it.effect("a finished follow-up can validate the worktree its first run prepared", () =>
  Effect.gen(function* () {
    const repo = makeRepo();
    const worktree = makeTask(repo);
    const taskId = NodeId.make("review-follow-up");
    const result = yield* MergeTaskMcpService.MergeTaskMcpService.pipe(
      Effect.flatMap((service) =>
        service.merge(
          scopeFor(leadId),
          { taskId },
          {
            ...taskDetails("task/one", worktree),
            taskId,
            childRunId: RunId.make("review-follow-up"),
          },
        ),
      ),
      Effect.provide(serviceLayer(repo, "lead", undefined, true)),
    );
    assert.match(result.text, /^Validated/u);
  }),
);

it.effect.each([
  // The run that started last decides, as before: a run left open before it does not.
  { name: "ended", statuses: ["completed", "completed"], merges: true, wholeReads: 0 },
  { name: "at work", statuses: ["completed", "running"], merges: false, wholeReads: 1 },
  { name: "open earlier", statuses: ["waiting", "completed"], merges: true, wholeReads: 2 },
])(
  "a merge reads the task's whole history only while a run is open ($name)",
  ({ statuses, merges, wholeReads }) =>
    Effect.gen(function* () {
      const repo = makeRepo();
      const worktree = makeTask(repo);
      let whole = 0;
      const result = yield* MergeTaskMcpService.MergeTaskMcpService.pipe(
        Effect.flatMap((service) =>
          service.merge(
            scopeFor(leadId),
            { taskId: NodeId.make("task-1") },
            taskDetails("task/one", worktree),
          ),
        ),
        Effect.provide(
          serviceLayer(repo, "lead", undefined, true, (threadId, filter) => {
            const records = recordsFor(threadId, repo, "lead", true) as {
              readonly runs: ReadonlyArray<{ readonly id: RunId }>;
            };
            if (threadId === childId && !filter?.activeRunsOnly && !filter?.runIds) whole += 1;
            const runs = records.runs
              .map((run, index) => ({ ...run, status: statuses[index]! }))
              .filter((run) => !filter?.runIds || filter.runIds.includes(run.id))
              .filter(
                (run) => !filter?.activeRunsOnly || ["running", "waiting"].includes(run.status),
              );
            return { ...records, runs } as never;
          }),
        ),
        Effect.result,
      );
      assert.equal(Result.isSuccess(result), merges);
      assert.equal(whole, wholeReads);
    }),
);

it.effect("merge validation cannot silently drop a detached child commit", () =>
  Effect.gen(function* () {
    const repo = makeRepo();
    const worktree = makeTask(repo);
    gitSync(worktree, ["switch", "--detach"]);
    NodeFS.writeFileSync(NodePath.join(worktree, "extra.txt"), "last change");
    gitSync(worktree, ["add", "extra.txt"]);
    gitSync(worktree, ["commit", "-m", "last change"]);
    const tip = gitSync(worktree, ["rev-parse", "HEAD"]);
    const result = yield* Effect.exit(mergeWith(repo, taskDetails("task/one", worktree)));
    if (result._tag !== "Failure") assert.fail("Expected an unmerged HEAD to be refused");
    assert.include(String(result.cause), tip);
    assert.include(String(result.cause), "Keep the commit");
    assert.isTrue(noTempMergeWorktrees(repo));
    gitSync(worktree, ["switch", "--detach", "task/one"]);
    assert.match((yield* mergeWith(repo, taskDetails("task/one", worktree))).text, /^Validated/u);
  }),
);

it.effect("a merge is signed with a key that only the person's own agent holds", () =>
  Effect.gen(function* () {
    const repo = makeRepo();
    const worktree = makeTask(repo);
    const signer = NodePath.join(tempDir("merge-task-signer-"), "sign");
    // As ssh-keygen: without the agent's socket there is no key to sign with.
    NodeFS.writeFileSync(
      signer,
      `#!/bin/sh
[ "$SSH_AUTH_SOCK" = /agent/socket ] || { echo "Couldn't find key in agent?" >&2; exit 1; }
for last; do :; done
printf -- '-----BEGIN SSH SIGNATURE-----\\nZmFrZQ==\\n-----END SSH SIGNATURE-----\\n' > "$last.sig"
`,
      { mode: 0o755 },
    );
    for (const [key, value] of [
      ["commit.gpgsign", "true"],
      ["gpg.format", "ssh"],
      ["gpg.ssh.program", signer],
      ["user.signingkey", "key::ssh-ed25519 AAAA"],
    ])
      gitSync(repo, ["config", key!, value!]);
    const result = yield* mergeWith(repo, taskDetails("task/one", worktree)).pipe(
      Effect.provideService(HostProcess.Environment, {
        ...process.env,
        SSH_AUTH_SOCK: "/agent/socket",
      }),
    );
    assert.match(result.text, /^Validated\./u);
    const commit = gitSync(repo, ["cat-file", "commit", "refs/t3/merge-task/task-1"]);
    assert.include(commit, "BEGIN SSH SIGNATURE");
  }),
);

it.effect("a merge carries the name from Git settings in the person's own settings folder", () =>
  Effect.gen(function* () {
    const repo = makeRepo();
    const worktree = makeTask(repo);
    const settings = tempDir("merge-task-xdg-");
    NodeFS.mkdirSync(NodePath.join(settings, "git"));
    NodeFS.writeFileSync(
      NodePath.join(settings, "git", "config"),
      "[user]\n\tname = Kept Elsewhere\n\temail = elsewhere@example.test\n",
    );
    gitSync(repo, ["config", "--unset", "user.name"]);
    gitSync(repo, ["config", "--unset", "user.email"]);
    const result = yield* mergeWith(repo, taskDetails("task/one", worktree)).pipe(
      Effect.provideService(HostProcess.Environment, {
        ...process.env,
        HOME: tempDir("merge-task-home-"),
        XDG_CONFIG_HOME: settings,
      }),
    );
    assert.match(result.text, /^Validated\./u);
    assert.equal(
      gitSync(repo, ["log", "-1", "--format=%an <%ae>", "refs/t3/merge-task/task-1"]),
      "Kept Elsewhere <elsewhere@example.test>",
    );
  }),
);

it.effect("a task merges into its base branch also after that branch got another name", () =>
  Effect.gen(function* () {
    const repo = makeRepo();
    const worktree = makeTask(repo);
    // A new chat's branch gets its real name while the chat may have started a subagent already.
    gitSync(repo, ["branch", "-m", "main", "fix-the-parser"]);
    const result = yield* mergeWith(repo, taskDetails("task/one", worktree));
    assert.match(result.text, /^Validated\. To apply: /u);
    gitSync(repo, ["merge", "--ff-only", "refs/t3/merge-task/task-1"]);
    assert.equal(NodeFS.readFileSync(NodePath.join(repo, "file.txt"), "utf8"), "task\n");
  }),
);

it.effect("a task whose base branch is gone does not merge into another one", () =>
  Effect.gen(function* () {
    const repo = makeRepo();
    const worktree = makeTask(repo);
    gitSync(repo, ["checkout", "-b", "other"]);
    gitSync(repo, ["branch", "-D", "main"]);
    const exit = yield* Effect.exit(mergeWith(repo, taskDetails("task/one", worktree)));
    assert.isTrue(
      exit._tag === "Failure" && String(exit.cause).includes("Branch main does not exist"),
    );
  }),
);
