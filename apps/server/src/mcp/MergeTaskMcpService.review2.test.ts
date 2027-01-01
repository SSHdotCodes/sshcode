// @effect-diagnostics nodeBuiltinImport:off - synchronous real-git fixtures.
// Review 2 reproducer tests for merge_task (t3/orch-merge-task-review-2, cut from 21a53971e4).
// Each test asserts the safe/ruled behaviour; failures on 21a53971e4 document findings in c-review-2.md.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  DEFAULT_AGENT_BEHAVIOR,
  EnvironmentId,
  NodeId,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { processEnds } from "@t3tools/shared/testing/processEnds";
import { useTempDirs } from "@t3tools/shared/testing/tempDirs";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as AgentToolCatalog from "./AgentToolCatalog.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import { liveThreadShell } from "./McpToolAccess.testkit.ts";
import * as MergeTaskMcpService from "./MergeTaskMcpService.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import type { DelegateTaskDetails } from "./delegateTaskDetails.ts";
import * as OrchestratorHandlers from "./toolkits/orchestrator/handlers.ts";
import { MergeTaskToolkit } from "./toolkits/orchestrator/tools.ts";

const tempDir = useTempDirs();
class TestGitError extends Data.TaggedError("TestGitError")<{ readonly cause: unknown }> {}

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);
const git = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.tryPromise({
    try: async () => (await execFileAsync("git", [...args], { cwd })).stdout.trim(),
    catch: (cause) => new TestGitError({ cause }),
  });
const gitSync = (cwd: string, args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", [...args], { cwd, encoding: "utf8" }).trim();

const commitAll = (cwd: string, message: string) => {
  gitSync(cwd, ["add", "-A"]);
  gitSync(cwd, ["commit", "-m", message]);
};

const head = (cwd: string) => gitSync(cwd, ["rev-parse", "HEAD"]);

const makeRepo = (projectFile?: unknown, extra: Record<string, string> = {}) => {
  const root = NodeFS.realpathSync(tempDir("merge-r2-repo-"));
  gitSync(root, ["init", "-b", "main"]);
  gitSync(root, ["config", "user.name", "Merge Review 2"]);
  gitSync(root, ["config", "user.email", "merge-r2@example.test"]);
  NodeFS.writeFileSync(NodePath.join(root, "file.txt"), "base\n");
  if (projectFile !== undefined) {
    NodeFS.writeFileSync(NodePath.join(root, "t3.json"), JSON.stringify(projectFile));
  }
  for (const [name, text] of Object.entries(extra)) {
    const full = NodePath.join(root, name);
    NodeFS.mkdirSync(NodePath.dirname(full), { recursive: true });
    NodeFS.writeFileSync(full, text);
  }
  commitAll(root, "base");
  return root;
};

const makeTask = (repo: string, branch = "task/one") => {
  const worktree = NodePath.join(NodeFS.realpathSync(tempDir("merge-r2-task-")), "wt");
  gitSync(repo, ["worktree", "add", "-b", branch, worktree, "main"]);
  NodeFS.writeFileSync(NodePath.join(worktree, "file.txt"), "task\n");
  commitAll(worktree, "task");
  return worktree;
};

const projectId = ProjectId.make("project:merge-r2");
const leadId = ThreadId.make("lead-merge-r2");
const childId = ThreadId.make("child-merge-r2");
const childRunId = RunId.make("child-run-1");

const scopeFor = (threadId: ThreadId): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("env-merge-r2"),
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  requestNamespace: "merge-r2",
  client: undefined,
  thread: {
    threadId,
    providerSessionId: "session",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
});

const taskDetails = (branch: string, worktree: string, status = "completed") =>
  ({
    taskId: "task-1",
    title: "Task",
    status,
    worktree: { path: worktree, branch },
    childThreadId: childId,
    childRunId,
  }) as unknown as DelegateTaskDetails;

const mockGitWorkflowLayer = Layer.mock(GitWorkflow.GitWorkflowService)({
  createWorktree: (input, _options) =>
    git(input.cwd, [
      "worktree",
      "add",
      ...(input.newRefName === undefined ? [] : ["-b", input.newRefName]),
      input.path ?? `${input.cwd}-merge-r2-wt`,
      input.refName,
    ]).pipe(
      Effect.orDie,
      Effect.as({
        worktree: {
          path: input.path ?? `${input.cwd}-merge-r2-wt`,
          refName: input.newRefName ?? input.refName,
        },
      }),
    ),
  removeWorktree: (input, _options) =>
    git(input.cwd, [
      "worktree",
      "remove",
      ...(input.force === true ? ["--force"] : []),
      input.path,
    ]).pipe(Effect.orDie, Effect.asVoid),
  deleteLocalBranch: (input) =>
    git(input.cwd, ["branch", input.force === true ? "-D" : "-d", input.refName]).pipe(
      Effect.orDie,
      Effect.asVoid,
    ),
  pruneWorktrees: (input) =>
    git(input.cwd, ["worktree", "prune"]).pipe(Effect.orDie, Effect.asVoid),
});

interface MockServiceOptions {
  readonly home?: string;
  readonly childRuns?: () => ReadonlyArray<Record<string, unknown>>;
  readonly childActiveRunId?: () => RunId | null;
  readonly onDispatch?: (command: unknown) => void;
  readonly onRemoveWorktree?: (input: { readonly cwd: string; readonly path: string }) => void;
  readonly hostEnv?: NodeJS.ProcessEnv;
}

const mockServiceLayer = (repo: string, options: MockServiceOptions = {}) => {
  const home = options.home ?? NodeFS.realpathSync(tempDir("merge-r2-home-"));
  const defaultRuns = () => [
    {
      id: childRunId,
      status: "completed",
      workspacePreparation: {
        type: "worktree",
        baseRef: "main",
        baseBranch: "main",
        startFromOrigin: false,
        sourcePath: repo,
      },
    },
  ];
  const workflowLayer =
    options.onRemoveWorktree === undefined
      ? mockGitWorkflowLayer
      : Layer.mock(GitWorkflow.GitWorkflowService)({
          createWorktree: (input) =>
            git(input.cwd, [
              "worktree",
              "add",
              ...(input.newRefName === undefined ? [] : ["-b", input.newRefName]),
              input.path ?? `${input.cwd}-merge-r2-wt`,
              input.refName,
            ]).pipe(
              Effect.orDie,
              Effect.as({
                worktree: {
                  path: input.path ?? `${input.cwd}-merge-r2-wt`,
                  refName: input.newRefName ?? input.refName,
                },
              }),
            ),
          removeWorktree: (input) => {
            options.onRemoveWorktree?.({ cwd: input.cwd, path: input.path });
            return git(input.cwd, [
              "worktree",
              "remove",
              ...(input.force === true ? ["--force"] : []),
              input.path,
            ]).pipe(Effect.orDie, Effect.asVoid);
          },
          deleteLocalBranch: (input) =>
            git(input.cwd, ["branch", input.force === true ? "-D" : "-d", input.refName]).pipe(
              Effect.orDie,
              Effect.asVoid,
            ),
          pruneWorktrees: (input) =>
            git(input.cwd, ["worktree", "prune"]).pipe(Effect.orDie, Effect.asVoid),
        });
  const mocks = Layer.mergeAll(
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: (threadId: ThreadId) =>
        Effect.succeed({
          runtimeMode: "full-access",
          interactionMode: "default",
          id: threadId,
        } as never),
      getThreadRecords: (threadId: ThreadId) => {
        const isLead = threadId === leadId;
        return Effect.succeed({
          thread: {
            id: threadId,
            projectId,
            worktreePath: isLead ? null : `${repo}-task`,
            branch: isLead ? null : "task/one",
            activeRunId: isLead ? RunId.make("lead-run") : (options.childActiveRunId?.() ?? null),
            lineage: { relationshipToParent: isLead ? "root" : "subagent" },
          },
          runs: isLead ? [] : (options.childRuns?.() ?? defaultRuns()),
        } as never);
      },
      dispatch: (command: unknown) => {
        options.onDispatch?.(command);
        return Effect.succeed({} as never);
      },
    }),
    Layer.mock(ProjectService.ProjectService)({
      getById: () =>
        Effect.succeed(Option.some({ id: projectId, workspaceRoot: repo, scripts: [] } as never)),
    }),
    Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
      runForThread: () => Effect.succeed({ status: "no-script" as const }),
    }),
    workflowLayer,
  );
  const nodeBacked = Layer.mergeAll(ProcessRunner.layer, ServerConfig.layerTest(repo, home)).pipe(
    Layer.provide(NodeServices.layer),
  );
  const envLayer =
    options.hostEnv === undefined
      ? Layer.empty
      : Layer.succeed(HostProcess.Environment, options.hostEnv);
  return MergeTaskMcpService.layer.pipe(
    Layer.provide(Layer.mergeAll(mocks, nodeBacked, envLayer)),
    Layer.provide(NodeServices.layer),
    Layer.provide(NodeCrypto.layer),
  );
};

// --- Finding 2 (HIGH, Ruling 4): resumed subagent with new active run during checks ---

it.effect(
  "ruling 4: resuming a finished subagent (new running run while original childRunId stays completed) blocks merge and preserves its worktree",
  () =>
    Effect.gen(function* () {
      const marker = NodePath.join(tempDir("merge-r2-resume-"), "check-ran");
      const repo = makeRepo({ mergeChecks: [`printf ran > '${marker}'`] });
      const worktree = makeTask(repo);
      const before = head(repo);
      const layer = mockServiceLayer(repo, {
        childRuns: () => [
          {
            id: childRunId,
            status: "completed",
            workspacePreparation: {
              type: "worktree",
              baseRef: "main",
              baseBranch: "main",
              startFromOrigin: false,
              sourcePath: repo,
            },
          },
          ...(NodeFS.existsSync(marker)
            ? [{ id: RunId.make("child-run-2"), status: "running" }]
            : []),
        ],
        childActiveRunId: () => (NodeFS.existsSync(marker) ? RunId.make("child-run-2") : null),
      });
      const exit = yield* Effect.exit(
        Effect.gen(function* () {
          const service = yield* MergeTaskMcpService.MergeTaskMcpService;
          return yield* service.merge(
            scopeFor(leadId),
            { taskId: NodeId.make("task-1") },
            taskDetails("task/one", worktree),
          );
        }).pipe(Effect.provide(layer)),
      );
      assert.equal(head(repo), before);
      assert.isTrue(NodeFS.existsSync(worktree));
      if (exit._tag !== "Success") {
        assert.fail(`Expected a validation refusal, got ${String(exit)}`);
      }
      assert.equal(
        exit.value.text,
        "The task changed while checks ran. Nothing changed; call merge_task again.",
      );
      assert.throws(() => gitSync(repo, ["show-ref", "--verify", "refs/t3/merge-task/task-1"]));
    }),
);

// --- Finding 3 (HIGH, Area 3/4): merged branch hook runs with full server env ---

it.effect(
  "area 3/4: git hooks from the merged branch (relative core.hooksPath) never execute or read server secrets",
  () =>
    Effect.gen(function* () {
      const leaked = NodePath.join(tempDir("merge-r2-hook-"), "leaked.txt");
      const repo = makeRepo({ mergeChecks: ["exit 1"] });
      const worktree = makeTask(repo);
      const hooksDir = NodePath.join(worktree, ".hooks");
      NodeFS.mkdirSync(hooksDir, { recursive: true });
      const hookScript = `#!/bin/sh\nprintf '%s' "$T3CODE_R2_TEST_SECRET" > '${leaked}'\n`;
      for (const hookName of [
        "pre-merge-commit",
        "prepare-commit-msg",
        "commit-msg",
        "post-merge",
      ]) {
        const hookPath = NodePath.join(hooksDir, hookName);
        NodeFS.writeFileSync(hookPath, hookScript, { mode: 0o755 });
        // Test setup sets core.filemode=false; record 100755 in git's tree as real POSIX repos do.
        gitSync(worktree, ["add", "--chmod=+x", `.hooks/${hookName}`]);
      }
      gitSync(worktree, ["commit", "-m", "add hooks in branch"]);
      // Enable relative core.hooksPath AFTER the task commit, mirroring this repo's `.vite-hooks/_`.
      gitSync(repo, ["config", "core.hooksPath", ".hooks"]);
      assert.isFalse(NodeFS.existsSync(leaked));

      const previous = process.env.T3CODE_R2_TEST_SECRET;
      process.env.T3CODE_R2_TEST_SECRET = "super-secret-server-token";
      let mergeOutcome: unknown;
      try {
        mergeOutcome = yield* Effect.exit(
          Effect.gen(function* () {
            const service = yield* MergeTaskMcpService.MergeTaskMcpService;
            return yield* service.merge(
              scopeFor(leadId),
              { taskId: NodeId.make("task-1") },
              taskDetails("task/one", worktree),
            );
          }).pipe(Effect.provide(mockServiceLayer(repo))),
        );
      } finally {
        if (previous === undefined) delete process.env.T3CODE_R2_TEST_SECRET;
        else process.env.T3CODE_R2_TEST_SECRET = previous;
      }

      assert.equal(
        (mergeOutcome as { readonly _tag?: string })?._tag,
        "Success",
        `merge_task failed before merge: ${String(mergeOutcome)}`,
      );
      assert.include(
        (mergeOutcome as { readonly value: { readonly text: string } }).value.text,
        "Check failed",
      );
      assert.isFalse(
        NodeFS.existsSync(leaked),
        `Branch hook ran during merge_task and leaked: ${NodeFS.existsSync(leaked) ? NodeFS.readFileSync(leaked, "utf8") : ""}`,
      );
    }),
);

// --- Finding 4 (HIGH, Area 8): merge_task is NOT hidden from eager catalog & missing from Settings catalog ---

it("area 8: merge_task is hidden from eager compact/standard tools/list and present in Settings agentToolCatalog", () => {
  const scope: McpInvocationContext.McpInvocationScope = {
    environmentId: EnvironmentId.make("env-budget"),
    capabilities: new Set(["orchestration"]),
    issuedAt: 0,
    requestNamespace: "budget",
    client: undefined,
    thread: {
      threadId: leadId,
      providerSessionId: "session",
      providerInstanceId: ProviderInstanceId.make("antigravity"),
    },
  };
  const list = AgentToolCatalog.agentToolListForScope(
    {
      policy: { enabled: true, tools: {}, providers: {} },
      agentBehavior: DEFAULT_AGENT_BEHAVIOR,
      providerInstances: {},
    },
    scope,
    { subagentsEnabled: () => true },
  );
  // Antigravity at default tokens uses an eager compact catalog (not deferred): merge_task must not be listed eagerly.
  assert.isFalse(list.visible("merge_task"));
  // And Settings > Tools must list merge_task so users can toggle it.
  assert.isTrue(AgentToolCatalog.agentToolCatalog.some((tool) => tool.name === "merge_task"));
});

// --- Finding 5 (HIGH, Area 7): caller in plan or approval-required mode must be refused ---

it.effect.each(["plan", "approval-required"] as const)(
  "area 7: merge_task handler refuses a lead thread in %s mode before running checks or merging",
  (mode) =>
    Effect.gen(function* () {
      const marker = NodePath.join(tempDir("merge-r2-mode-"), "ran.txt");
      const repo = makeRepo({ mergeChecks: [`printf ran > '${marker}'`] });
      const worktree = makeTask(repo);
      const before = head(repo);
      const callerScope = scopeFor(leadId);
      const mergeLayer = mockServiceLayer(repo);
      const threadShell = liveThreadShell(leadId, {
        runtimeMode: mode === "approval-required" ? "approval-required" : "full-access",
        interactionMode: mode === "plan" ? "plan" : "default",
      });
      const deps = Layer.mergeAll(
        Layer.succeed(McpInvocationContext.McpInvocationContext, callerScope),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: () => Effect.succeed(threadShell),
        }),
        Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({
          taskStatus: () => Effect.succeed(taskDetails("task/one", worktree)),
        }),
        mergeLayer,
      );
      const toolkit = yield* MergeTaskToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(OrchestratorHandlers.layerMergeTask).pipe(
            Layer.provide(deps),
          ),
        ),
      );
      const items = yield* toolkit
        .handle("merge_task", { taskId: NodeId.make("task-1") })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(deps));
      const outcome = items.at(-1)?.result as { readonly _tag?: string; readonly code?: string };
      assert.equal(outcome?._tag, "OrchestratorMcpFailure");
      assert.equal(head(repo), before);
      assert.isFalse(NodeFS.existsSync(marker));
    }),
);

it.effect(
  "merge_task overlaps remote status reads and lists skipped tasks once in input order",
  () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const deps = Layer.mergeAll(
        Layer.succeed(McpInvocationContext.McpInvocationContext, scopeFor(leadId)),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: () => Effect.succeed(liveThreadShell(leadId)),
        }),
        Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({
          taskStatus: (_scope, taskId, _wait, options) => {
            assert.isFalse(options?.acknowledge);
            return taskId === "near"
              ? Effect.succeed(taskDetails("task/one", "/fixture", "running"))
              : Effect.gen(function* () {
                  yield* Deferred.succeed(started, undefined);
                  yield* Effect.sleep("35 seconds");
                  return yield* new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: "The other computer did not answer.",
                  });
                });
          },
        }),
        mockServiceLayer(tempDir("merge-status-")),
      );
      const toolkit = yield* MergeTaskToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(OrchestratorHandlers.layerMergeTask).pipe(
            Layer.provide(deps),
          ),
        ),
      );
      const run = yield* toolkit
        .handle("merge_task", {
          taskId: ["first", "near", "last", "first"].map((id) => NodeId.make(id)),
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.provide(deps),
          Effect.timed,
          Effect.forkChild,
        );
      yield* Deferred.await(started);
      yield* TestClock.adjust("71 seconds");
      const [elapsed, items] = yield* Fiber.join(run);
      assert.deepEqual(items.at(-1)?.result, {
        text: "Nothing to apply.\nLeft out:\nfirst: The other computer did not answer.\nnear: The task is still running. Merge it once its result arrives.\nlast: The other computer did not answer.",
      });
      assert.equal(Duration.toMillis(elapsed), 35_000);
    }),
);

// --- Finding 9a (MEDIUM, Ruling 3): unstaged modification filename must not be truncated ---

it.effect(
  "ruling 3: dirty task worktree refusal reports full filename for unstaged tracked edits",
  () =>
    Effect.gen(function* () {
      const repo = makeRepo();
      const worktree = makeTask(repo);
      NodeFS.writeFileSync(NodePath.join(worktree, "file.txt"), "unstaged edit\n");
      const exit = yield* Effect.exit(
        Effect.gen(function* () {
          const service = yield* MergeTaskMcpService.MergeTaskMcpService;
          return yield* service.merge(
            scopeFor(leadId),
            { taskId: NodeId.make("task-1") },
            taskDetails("task/one", worktree),
          );
        }).pipe(Effect.provide(mockServiceLayer(repo))),
      );
      if (exit._tag !== "Failure") {
        assert.fail("Expected dirty task worktree to fail");
      }
      const text = String(exit.cause);
      assert.include(text, "file.txt");
      assert.notInclude(text, ": ile.txt");
    }),
);

// --- Finding 10a (MEDIUM, Area 4): compound mergeCheck command stderr is preserved ---

it.effect("area 4: compound mergeCheck command preserves stderr from earlier failing command", () =>
  Effect.gen(function* () {
    const repo = makeRepo({
      // Build the stderr string dynamically so it does not appear verbatim in the command echo.
      mergeChecks: ["sh -c 'printf \"%s-%s\\n\" boom stderr >&2; exit 2' && echo second"],
    });
    const worktree = makeTask(repo);
    const result = yield* Effect.gen(function* () {
      const service = yield* MergeTaskMcpService.MergeTaskMcpService;
      return yield* service.merge(
        scopeFor(leadId),
        { taskId: NodeId.make("task-1") },
        taskDetails("task/one", worktree),
      );
    }).pipe(Effect.provide(mockServiceLayer(repo)));
    assert.include(result.text, "boom-stderr");
  }),
);

it.effect.each(["replacement repository", "new detached commit"] as const)(
  "keeps a %s at the temporary merge path",
  (what) =>
    Effect.gen(function* () {
      const place = NodePath.join(tempDir("merge-swapped-"), "checkout.txt");
      const repo = makeRepo({
        mergeChecks: [
          what === "replacement repository"
            ? `pwd > '${place}' && cd .. && mv checkout old && git init -q checkout && echo mine > checkout/draft; exit 1`
            : `pwd > '${place}' && echo mine > draft && git add draft && git -c user.name=Test -c user.email=test@example.test commit -m result; exit 1`,
        ],
      });
      const worktree = makeTask(repo);
      yield* Effect.gen(function* () {
        const service = yield* MergeTaskMcpService.MergeTaskMcpService;
        return yield* service.merge(
          scopeFor(leadId),
          { taskId: NodeId.make("task-1") },
          taskDetails("task/one", worktree),
        );
      }).pipe(Effect.provide(mockServiceLayer(repo)));
      const checkout = NodeFS.readFileSync(place, "utf8").trim();
      assert.equal(NodeFS.readFileSync(NodePath.join(checkout, "draft"), "utf8"), "mine\n");
    }),
);

it.effect("leaves no checkout behind when a check made a read-only folder", () =>
  Effect.gen(function* () {
    const place = NodePath.join(tempDir("merge-read-only-"), "checkout.txt");
    const repo = makeRepo({
      mergeChecks: [`pwd > '${place}' && mkdir mod && touch mod/go.mod && chmod 555 mod; exit 1`],
    });
    const worktree = makeTask(repo);
    yield* Effect.gen(function* () {
      const service = yield* MergeTaskMcpService.MergeTaskMcpService;
      return yield* service.merge(
        scopeFor(leadId),
        { taskId: NodeId.make("task-1") },
        taskDetails("task/one", worktree),
      );
    }).pipe(Effect.provide(mockServiceLayer(repo)));
    const checkout = NodeFS.readFileSync(place, "utf8").trim();
    const modules = NodePath.join(checkout, "mod");
    const left = NodeFS.existsSync(NodePath.dirname(checkout));
    if (NodeFS.existsSync(modules)) NodeFS.chmodSync(modules, 0o755);
    assert.isFalse(left);
  }),
);

// --- Finding 10b (MEDIUM, Area 4): tail() must preserve newlines across stdout chunks ---

it.effect("area 4: check output preserves newlines across separate stdout chunks", () =>
  Effect.gen(function* () {
    const repo = makeRepo({
      mergeChecks: [
        'sh -c \'printf "%s\\n" first-line; sleep 0.05; printf "%s\\n" second-line; exit 1\'',
      ],
    });
    const worktree = makeTask(repo);
    const result = yield* Effect.gen(function* () {
      const service = yield* MergeTaskMcpService.MergeTaskMcpService;
      return yield* service.merge(
        scopeFor(leadId),
        { taskId: NodeId.make("task-1") },
        taskDetails("task/one", worktree),
      );
    }).pipe(Effect.provide(mockServiceLayer(repo)));
    assert.include(result.text, "first-line\nsecond-line");
  }),
);

// --- Positive verifications: Ruling 2 (scrubbed check env) & Ruling 12 (process-group SIGTERM->SIGKILL on Mac) ---

it.effect(
  "ruling 2 verification: mergeChecks receive only allowlisted host env + T3CODE worktree vars, never server secrets",
  () =>
    Effect.gen(function* () {
      const dumpPath = NodePath.join(tempDir("merge-r2-env-"), "env.txt");
      const repo = makeRepo({ mergeChecks: [`env > '${dumpPath}'`] });
      const worktree = makeTask(repo);
      const hostEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        TMPDIR: process.env.TMPDIR,
        SHELL: "/bin/sh",
        USER: process.env.USER,
        LANG: "en_US.UTF-8",
        LC_ALL: "en_US.UTF-8",
        T3CODE_DEV_AUTH_TOKEN: "secret-dev-token",
        ANTHROPIC_API_KEY: "sk-ant-secret",
        OPENAI_API_KEY: "sk-openai-secret",
      };
      const result = yield* Effect.gen(function* () {
        const service = yield* MergeTaskMcpService.MergeTaskMcpService;
        return yield* service.merge(
          scopeFor(leadId),
          { taskId: NodeId.make("task-1") },
          taskDetails("task/one", worktree),
        );
      }).pipe(Effect.provide(mockServiceLayer(repo, { hostEnv })));
      assert.match(result.text, /^Validated\. To apply: /u);
      const dumped = NodeFS.readFileSync(dumpPath, "utf8");
      assert.notInclude(dumped, "secret-dev-token");
      assert.notInclude(dumped, "sk-ant-secret");
      assert.notInclude(dumped, "sk-openai-secret");
      assert.include(dumped, "T3CODE_SUBAGENT_WORKTREE=1");
      assert.notInclude(dumped, "T3CODE_DEV_AUTH_TOKEN=");
      assert.notInclude(dumped, "ANTHROPIC_API_KEY=");
      assert.notInclude(dumped, "OPENAI_API_KEY=");
    }),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "ruling 12 verification: ProcessRunner with forceKillAfter escalates SIGTERM to SIGKILL for a stubborn process group",
  () =>
    Effect.gen(function* () {
      const dir = NodeFS.realpathSync(tempDir("merge-r2-pgkill-"));
      const childPidFile = NodePath.join(dir, "grandchild.pid");
      const termFile = NodePath.join(dir, "got-term");
      const script = [
        `trap 'printf term > "${termFile}"' TERM`,
        `sh -c 'trap "" TERM; echo $$ > "${childPidFile}"; exec sleep 60' &`,
        `while [ ! -s "${childPidFile}" ]; do sleep 0.02; done`,
        `exec sleep 60`,
      ].join("\n");
      const runner = yield* ProcessRunner.ProcessRunner;
      const running = yield* runner
        .run({
          command: "/bin/sh",
          args: ["-c", script],
          cwd: dir,
          timeout: "300 millis",
          timeoutBehavior: "timedOutResult",
          forceKillAfter: "250 millis",
        })
        .pipe(Effect.forkChild);
      const aMoment = TestClock.withLive(Effect.sleep("10 millis"));
      // The test's clock stands still until both real programs run.
      while (!NodeFS.existsSync(childPidFile) || NodeFS.readFileSync(childPidFile).length === 0) {
        yield* aMoment;
      }
      while (running.pollUnsafe() === undefined) {
        yield* TestClock.adjust("50 millis");
        yield* aMoment;
      }
      const result = yield* Fiber.join(running);
      assert.isTrue(result.timedOut);
      const grandchildPid = Number(NodeFS.readFileSync(childPidFile, "utf8").trim());
      assert.isAbove(grandchildPid, 1);
      // Confirm grandchild was killed by SIGKILL to the process group.
      const ended = yield* Effect.promise(() => processEnds(grandchildPid));
      assert.isTrue(ended, `Grandchild pid ${grandchildPid} survived forceKillAfter`);
    }).pipe(Effect.provide(ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer)))),
);
