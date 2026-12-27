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

import * as TerminalManager from "../terminal/Manager.ts";
import * as ServerSettings from "../serverSettings.ts";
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
    yield* fileSystem.writeFileString(
      path.join(worktreePath, "t3.json"),
      JSON.stringify({
        scripts: [
          { name: "Dev", command: "vp run dev" },
          { name: "Setup Worktree", command: "node scripts/setup.ts", runOnWorktreeCreate: true },
        ],
      }),
    );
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
          project: { id: projectId, workspaceRoot: "/repo", scripts: [] },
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
    assert.equal(open.mock.calls[0]?.[0].env?.T3CODE_PROJECT_ROOT, "/repo");
    assert.include(write.mock.calls[0]?.[0].data, "node scripts/setup.ts\r");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
