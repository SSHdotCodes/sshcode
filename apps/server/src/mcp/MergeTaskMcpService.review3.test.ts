// @effect-diagnostics nodeBuiltinImport:off - synchronous real-git fixtures.
// @effect-diagnostics globalTimers:off - real-time waits while TestClock owns Effect time.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { DEFAULT_AGENT_BEHAVIOR } from "@t3tools/contracts";
import * as AgentToolCatalog from "./AgentToolCatalog.ts";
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
  beforeUpdateRef?: () => void,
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
  const loggingRunner = Layer.effect(
    ProcessRunner.ProcessRunner,
    Effect.gen(function* () {
      const inner = yield* ProcessRunner.ProcessRunner;
      return ProcessRunner.ProcessRunner.of({
        ...inner,
        run: (input) =>
          Effect.sync(() => {
            if (input.command === "git" && input.args?.includes("update-ref")) beforeUpdateRef?.();
          }).pipe(
            Effect.andThen(inner.run(input)),
            Effect.onExit((exit) =>
              Effect.sync(() => {
                if (input.command === "git" && input.args?.includes("worktree"))
                  NodeFS.appendFileSync(
                    NodePath.join(home, "git-log.txt"),
                    `${input.args.join(" ")} => ${exit._tag === "Success" ? `code ${String(exit.value.code)} ${exit.value.stderr}` : String(exit.cause)}\n`,
                  );
              }),
            ),
          ),
      });
    }),
  ).pipe(Layer.provide(ProcessRunner.layer));
  const nodeBacked = Layer.mergeAll(loggingRunner, ServerConfig.layerTest(repo, home)).pipe(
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
// ---------------------------------------------------------------------------
// Review 3
// ---------------------------------------------------------------------------

const realSleep = (ms: number) =>
  Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

/** Real-time wait for a file a check writes; TestClock does not drive setTimeout. */
const waitForFile = (file: string) =>
  Effect.gen(function* () {
    for (let i = 0; i < 400; i++) {
      if (NodeFS.existsSync(file) && NodeFS.readFileSync(file, "utf8").trim().length > 0) return;
      yield* realSleep(25);
    }
    return yield* Effect.die(new Error(`timed out waiting for ${file}`));
  });

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const waitDead = (pid: number) =>
  Effect.gen(function* () {
    for (let i = 0; i < 200 && alive(pid); i++) yield* realSleep(25);
    return !alive(pid);
  });

const worktreeEntries = (repo: string) =>
  gitSync(repo, ["worktree", "list", "--porcelain"])
    .split("\n")
    .filter((line) => line.startsWith("worktree "));

const adminEntries = (repo: string) => {
  const dir = NodePath.join(repo, ".git", "worktrees");
  return NodeFS.existsSync(dir)
    ? NodeFS.readdirSync(dir).filter((name) => name.includes("merge-task-"))
    : [];
};

const mergeEffect = (repo: string, task: DelegateTaskDetails) =>
  Effect.gen(function* () {
    const service = yield* MergeTaskMcpService.MergeTaskMcpService;
    return yield* service.merge(scopeFor(leadId), { taskId: NodeId.make("task-1") }, task);
  }).pipe(Effect.provide(serviceLayer(repo)));

it("R3-1: merge_task is reachable through the deferred dispatcher's visibility gate", () => {
  // DeferredMcpCatalog.layerDeferredMcpDispatcher refuses any name for which
  // agentToolListForScope(...).visible(name) is false, and the deferred index is
  // built from the same visible-filtered tools/list. Test both harness kinds.
  const lead: McpInvocationScope = {
    ...scopeFor(leadId),
    thread: {
      threadId: leadId,
      providerSessionId: "session",
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    },
  };
  for (const tokens of ["low", "default"] as const) {
    const list = AgentToolCatalog.agentToolListForScope(
      {
        policy: { enabled: true, tools: {}, providers: {} },
        agentBehavior: { ...DEFAULT_AGENT_BEHAVIOR, tokens },
        providerInstances: {
          [ProviderInstanceId.make("claudeAgent")]: { driver: "claudeAgent" },
        } as never,
      },
      lead,
      { subagentsEnabled: () => true },
    );
    // A sibling orchestration tool is reachable for this same caller.
    assert.isTrue(list.visible("task_cancel"), `task_cancel visible at ${tokens}`);
    // merge_task uses the same visibility gate, so it can be listed, indexed or dispatched.
    assert.isTrue(list.visible("merge_task"), `merge_task reachable at ${tokens}`);
  }
});

it.effect("R3-2: checks receive exactly the scrubbed environment", () =>
  Effect.gen(function* () {
    const out = NodePath.join(tempDir("merge-r3-env-"), "env.txt");
    const repo = makeRepo([`env > '${out}'`]);
    const worktree = makeTask(repo);
    const result = yield* mergeWith(repo, taskDetails("task/one", worktree));
    assert.match(result.text, /^Validated\./u);
    const names = NodeFS.readFileSync(out, "utf8")
      .split("\n")
      .map((line) => line.split("=")[0] ?? "")
      .filter(
        (name) =>
          name.length > 0 &&
          name !== "_" &&
          name !== "PWD" &&
          name !== "SHLVL" &&
          name !== "OLDPWD" &&
          name !== "LOGNAME",
      ); // set by the check shell itself (zsh)
    const allowed = new Set([
      "PATH",
      "HOME",
      "TMPDIR",
      "SHELL",
      "USER",
      "LANG",
      "T3CODE_PROJECT_ROOT",
      "T3CODE_WORKTREE_PATH",
      "T3CODE_SUBAGENT_WORKTREE",
      "COLORTERM",
      "NO_COLOR",
      "FORCE_COLOR",
    ]);
    // The check shell's own startup files may export more (a CI image's zshenv does). Those are
    // not passed down by the server: the same shell started with only the allowed names shows
    // them too, so anything beyond that baseline came through the scrub.
    const minimal = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => allowed.has(name) || name.startsWith("LC_")),
    );
    const baseline = new Set(
      NodeChildProcess.spawnSync(process.env.SHELL || "/bin/sh", ["-c", "env"], {
        env: minimal,
        encoding: "utf8",
      })
        .stdout.split("\n")
        .map((line) => line.split("=")[0] ?? ""),
    );
    const unexpected = names.filter(
      (name) => !allowed.has(name) && !name.startsWith("LC_") && !baseline.has(name),
    );
    assert.deepEqual(unexpected, []);
    assert.isFalse(names.some((name) => name.startsWith("GIT_")));
  }),
);

it.effect("R3-3: a check that times out is killed with its process group and leaves nothing", () =>
  Effect.gen(function* () {
    const dir = tempDir("merge-r3-timeout-");
    const pidFile = NodePath.join(dir, "child.pid");
    const repo = makeRepo([`sleep 600 & echo $! > '${pidFile}'; wait`]);
    const worktree = makeTask(repo);
    const service = yield* MergeTaskMcpService.MergeTaskMcpService.pipe(
      Effect.provide(yield* Layer.build(serviceLayer(repo))),
    );
    const merge = service.merge(
      scopeFor(leadId),
      { taskId: NodeId.make("task-1") },
      taskDetails("task/one", worktree),
    );
    const fiber = yield* Effect.forkChild(merge);
    yield* waitForFile(pidFile);
    const pid = Number(NodeFS.readFileSync(pidFile, "utf8").trim());
    assert.isTrue(alive(pid));
    yield* TestClock.adjust("30 minutes");
    yield* realSleep(200);
    yield* TestClock.adjust("10 seconds");
    assert.match((yield* Fiber.join(fiber)).text, /^Still running after /u);
    assert.isTrue(yield* waitDead(pid));
    const result = yield* merge;
    assert.match(result.text, /timed out after 30 minutes\. Nothing changed\./u);
    assert.isTrue(yield* waitDead(pid), "background grandchild of the check was killed");
    assert.isTrue(noTempMergeWorktrees(repo));
    const log = NodeFS.readFileSync(NodePath.join(serviceHomes.get(repo)!, "git-log.txt"), "utf8");
    assert.deepEqual(adminEntries(repo), [], log);
    assert.equal(
      worktreeEntries(repo).length,
      2,
      gitSync(repo, ["worktree", "list", "--porcelain"]),
    );
    assert.throws(() => gitSync(repo, ["show-ref", "--verify", "refs/t3/merge-task/task-1"]));
  }),
);

it.effect("a merge with a long check answers in time, and the next call joins the same check", () =>
  Effect.gen(function* () {
    const dir = tempDir("merge-r3-slow-");
    const runs = NodePath.join(dir, "runs.txt");
    const go = NodePath.join(dir, "go");
    const check = `echo run >> '${runs}'; while [ ! -e '${go}' ]; do sleep 0.02; done`;
    const repo = makeRepo([check]);
    const worktree = makeTask(repo);
    yield* Effect.gen(function* () {
      const service = yield* MergeTaskMcpService.MergeTaskMcpService;
      const merge = service.merge(
        scopeFor(leadId),
        { taskId: NodeId.make("task-1") },
        taskDetails("task/one", worktree),
      );
      const first = yield* Effect.forkChild(merge);
      yield* waitForFile(runs);
      yield* TestClock.adjust("45 seconds");
      assert.equal(
        (yield* Fiber.join(first)).text,
        `Still running after 45s: ${check}\nIt goes on. Do other work, then call merge_task again for the result.`,
      );
      // It ends while nobody waits; the next call has the result without a second run.
      NodeFS.writeFileSync(go, "");
      yield* waitForFile(NodePath.join(repo, ".git/refs/t3/merge-task/task-1"));
      assert.match((yield* merge).text, /^Validated\. To apply: /u);
      assert.equal(NodeFS.readFileSync(runs, "utf8"), "run\n");
      // Told once: asking again checks again, as before.
      assert.match((yield* merge).text, /^Validated\. To apply: /u);
      assert.equal(NodeFS.readFileSync(runs, "utf8"), "run\nrun\n");
    }).pipe(Effect.provide(serviceLayer(repo)));
    assert.isTrue(noTempMergeWorktrees(repo));
  }),
);

it.effect.each(["base", "task"] as const)(
  "refuses to publish a merge if the %s moves at the last write",
  (which) =>
    Effect.gen(function* () {
      const repo = makeRepo();
      const worktree = makeTask(repo);
      const changed = which === "base" ? repo : worktree;
      const original = gitSync(changed, ["rev-parse", "HEAD"]);
      const layer = serviceLayer(repo, "lead", undefined, () => {
        gitSync(changed, ["commit", "--allow-empty", "-m", "Concurrent change"]);
      });
      const result = yield* MergeTaskMcpService.MergeTaskMcpService.pipe(
        Effect.flatMap((service) =>
          service.merge(
            scopeFor(leadId),
            { taskId: NodeId.make("task-1") },
            taskDetails("task/one", worktree),
          ),
        ),
        Effect.provide(layer),
        Effect.result,
      );
      assert.notEqual(gitSync(changed, ["rev-parse", "HEAD"]), original);
      assert.equal(result._tag, "Failure");
      if (result._tag === "Failure") {
        assert.include(result.failure.message, "Call merge_task again");
        assert.include(result.failure.message, "Nothing changed.");
        assert.notInclude(result.failure.message, "fatal: verify");
      }
      assert.equal(gitSync(repo, ["for-each-ref", "refs/t3/merge-task"]), "");
    }),
);

it.effect("refuses cleanly when a ref lock is held without advising manual lock removal", () =>
  Effect.gen(function* () {
    const repo = makeRepo();
    const worktree = makeTask(repo);
    const baseHead = gitSync(repo, ["rev-parse", "HEAD"]);
    // Owner has both staged and unstaged edits in the base checkout.
    NodeFS.writeFileSync(NodePath.join(repo, "owner.txt"), "staged\n");
    gitSync(repo, ["add", "owner.txt"]);
    NodeFS.writeFileSync(NodePath.join(repo, "owner.txt"), "unstaged\n");
    const lockPath = NodePath.join(repo, ".git/refs/heads/main.lock");
    const layer = serviceLayer(repo, "lead", undefined, () => {
      NodeFS.writeFileSync(lockPath, "");
    });
    const result = yield* MergeTaskMcpService.MergeTaskMcpService.pipe(
      Effect.flatMap((service) =>
        service.merge(
          scopeFor(leadId),
          { taskId: NodeId.make("task-1") },
          taskDetails("task/one", worktree),
        ),
      ),
      Effect.provide(layer),
      Effect.result,
    );
    NodeFS.rmSync(lockPath, { force: true });
    assert.equal(result._tag, "Failure");
    if (result._tag === "Failure") {
      assert.include(result.failure.message, "lock");
      assert.include(result.failure.message, "Nothing changed.");
      assert.notInclude(result.failure.message, "remove the file manually");
    }
    assert.equal(gitSync(repo, ["rev-parse", "HEAD"]), baseHead);
    assert.equal(gitSync(repo, ["diff", "--cached", "--name-only"]), "owner.txt");
    assert.equal(NodeFS.readFileSync(NodePath.join(repo, "owner.txt"), "utf8"), "unstaged\n");
    assert.equal(gitSync(repo, ["for-each-ref", "refs/t3/merge-task"]), "");
  }),
);

it.effect(
  "handles odd branch names, packed refs, detached base, base in another worktree, empty-diff merge, and owner edits without touching user files",
  () =>
    Effect.gen(function* () {
      const repo = makeRepo();
      const oddBranch = `task/odd#1+2@3'"café`;
      const worktree = NodePath.join(tempDir("merge-r3-odd-"), "wt");
      gitSync(repo, ["worktree", "add", "-b", oddBranch, worktree, "HEAD"]);
      NodeFS.writeFileSync(NodePath.join(worktree, "file.txt"), "temp\n");
      gitSync(worktree, ["commit", "-am", "add change"]);
      // Revert the change so the merge commit has an empty tree diff against base.
      NodeFS.writeFileSync(NodePath.join(worktree, "file.txt"), "base\n");
      gitSync(worktree, ["commit", "-am", "revert change"]);
      // Pack all refs and detach base so main is not checked out anywhere.
      gitSync(repo, ["pack-refs", "--all"]);
      gitSync(repo, ["checkout", "--detach", "HEAD"]);
      // Owner has uncommitted edits in repo.
      NodeFS.writeFileSync(NodePath.join(repo, "file.txt"), "owner-wip\n");

      const detached = yield* MergeTaskMcpService.MergeTaskMcpService.pipe(
        Effect.flatMap((service) =>
          service.merge(
            scopeFor(leadId),
            { taskId: NodeId.make("task-odd") },
            taskDetails(oddBranch, worktree),
          ),
        ),
        Effect.provide(serviceLayer(repo)),
      );
      assert.include(detached.text, "not checked out anywhere");
      assert.equal(NodeFS.readFileSync(NodePath.join(repo, "file.txt"), "utf8"), "owner-wip\n");

      // Now check main out in another worktree; merge_task must point at that checkout.
      const otherCheckout = NodePath.join(tempDir("merge-r3-other-"), "base-wt");
      gitSync(repo, ["worktree", "add", otherCheckout, "main"]);
      const inOther = yield* MergeTaskMcpService.MergeTaskMcpService.pipe(
        Effect.flatMap((service) =>
          service.merge(
            scopeFor(leadId),
            { taskId: NodeId.make("task-odd") },
            taskDetails(oddBranch, worktree),
          ),
        ),
        Effect.provide(serviceLayer(repo)),
      );
      assert.include(inOther.text, otherCheckout);
      assert.equal(NodeFS.readFileSync(NodePath.join(repo, "file.txt"), "utf8"), "owner-wip\n");
    }),
);

it.effect("a call after the task's branch moved checks the new commit, not the old one", () =>
  Effect.gen(function* () {
    const dir = tempDir("merge-r3-moved-");
    const pidFile = NodePath.join(dir, "child.pid");
    // Hangs on the first commit only.
    const repo = makeRepo([
      `grep -q better file.txt || { sleep 600 & echo $! > '${pidFile}'; wait; }`,
    ]);
    const worktree = makeTask(repo);
    const result = yield* Effect.gen(function* () {
      const service = yield* MergeTaskMcpService.MergeTaskMcpService;
      const merge = service.merge(
        scopeFor(leadId),
        { taskId: NodeId.make("task-1") },
        taskDetails("task/one", worktree),
      );
      const first = yield* Effect.forkChild(merge);
      yield* waitForFile(pidFile);
      yield* TestClock.adjust("45 seconds");
      assert.match((yield* Fiber.join(first)).text, /^Still running after 45s: /u);
      NodeFS.writeFileSync(NodePath.join(worktree, "file.txt"), "better\n");
      gitSync(worktree, ["commit", "-am", "better"]);
      const second = yield* Effect.forkChild(merge);
      yield* realSleep(200);
      yield* TestClock.adjust("15 seconds");
      return yield* Fiber.join(second);
    }).pipe(Effect.provide(serviceLayer(repo)));
    assert.match(result.text, /^Validated\. To apply: /u);
    assert.isTrue(yield* waitDead(Number(NodeFS.readFileSync(pidFile, "utf8").trim())));
    assert.isTrue(noTempMergeWorktrees(repo));
  }),
);

it.effect("R3-4: interrupting the call kills the check's group and removes the temp worktree", () =>
  Effect.gen(function* () {
    const dir = tempDir("merge-r3-interrupt-");
    const pidFile = NodePath.join(dir, "child.pid");
    const repo = makeRepo([`sleep 600 & echo $! > '${pidFile}'; wait`]);
    const worktree = makeTask(repo);
    const fiber = yield* Effect.forkChild(mergeEffect(repo, taskDetails("task/one", worktree)));
    yield* waitForFile(pidFile);
    const pid = Number(NodeFS.readFileSync(pidFile, "utf8").trim());
    // TestClock must be able to advance a SIGTERM->SIGKILL grace if one is used.
    const interrupting = yield* Effect.forkChild(Fiber.interrupt(fiber));
    yield* realSleep(200);
    yield* TestClock.adjust("15 seconds");
    yield* Fiber.join(interrupting);
    assert.isTrue(yield* waitDead(pid), "background grandchild of the check was killed");
    assert.isTrue(noTempMergeWorktrees(repo));
    assert.deepEqual(adminEntries(repo), []);
    assert.equal(worktreeEntries(repo).length, 2);
    assert.throws(() => gitSync(repo, ["show-ref", "--verify", "refs/t3/merge-task/task-1"]));
  }),
);

it.effect("R3-5: conflict cleanup leaves no git worktree entry behind", () =>
  Effect.gen(function* () {
    const repo = makeRepo();
    const worktree = makeTask(repo);
    NodeFS.writeFileSync(NodePath.join(repo, "file.txt"), "base edit\n");
    gitSync(repo, ["commit", "-am", "conflicting base"]);
    const result = yield* mergeWith(repo, taskDetails("task/one", worktree));
    assert.match(result.text, /^Merge conflict in: file\.txt\./u);
    assert.deepEqual(adminEntries(repo), []);
    assert.equal(worktreeEntries(repo).length, 2);
  }),
);

it.effect("R3-6: the returned apply command works when pasted for a path with a space", () =>
  Effect.gen(function* () {
    const parent = tempDir("merge-r3-space-");
    const repo = NodePath.join(parent, "my repo");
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
    const pasted = NodeChildProcess.spawnSync("/bin/sh", ["-c", command], { encoding: "utf8" });
    assert.equal(pasted.status, 0, `pasted command failed: ${command}\n${pasted.stderr}`);
    assert.equal(NodeFS.readFileSync(NodePath.join(repo, "file.txt"), "utf8"), "task\n");
  }),
);
