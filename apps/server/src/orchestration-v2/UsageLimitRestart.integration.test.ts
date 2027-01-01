import { assert, it } from "@effect/vitest";
import { CommandId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import * as TestClock from "effect/testing/TestClock";
import * as ServerSettings from "../serverSettings.ts";
import { limitRecoveryCommand } from "./UsageLimitRecoveryWorker.ts";
import {
  accountA,
  accountB,
  ask,
  bootServer,
  createProject,
  createThread,
  faultProjectId,
  makeFaultFolder,
  userMessage,
} from "./testkit/FaultHarness.ts";

it.effect.each([true, false])(
  "a limit resets while the server is down before its next check (auto-resume was %s)",
  (autoResumeLimitedThreads) =>
    Effect.gen(function* () {
      const chat = ThreadId.make("thread:limit");
      const options = {
        folder: yield* makeFaultFolder,
        jobs: { one: [{ limit: 1 }, { say: "finished" }] },
      };
      const server = yield* bootServer({ ...options, settings: { autoResumeLimitedThreads } });
      yield* createProject(server);
      yield* server.send(createThread(chat));
      yield* server.send(userMessage(chat, ask("one")));
      yield* server.settle(2);
      const stopped = yield* server.projections.getThreadRecords(chat, ["runs"]);
      assert.equal(stopped.runs[0]?.status, "failed");
      const from = yield* server.kill;
      yield* TestClock.adjust("2 minutes");
      const restarted = yield* bootServer({
        ...options,
        from,
        settings: { autoResumeLimitedThreads: true },
      });
      yield* restarted.settle(20);
      const { runs } = yield* restarted.projections.getThreadRecords(chat, ["runs"]);
      assert.deepEqual(
        runs.map((run) => run.status),
        autoResumeLimitedThreads ? ["failed", "completed"] : ["failed"],
      );
    }).pipe(Effect.scoped),
);

it.effect.each([
  ["turned on again before the reset: resumes once", "before"],
  ["turned on again after the reset: an old stop stays stopped", "after"],
  ["turned on again, but settled in between: stays as its owner left it", "settled"],
] as const)("auto-resume turned off while a chat waits for its limit, and %s", ([, again]) =>
  Effect.gen(function* () {
    const chat = ThreadId.make("thread:limit");
    let settings!: ServerSettings.ServerSettingsService["Service"];
    const server = yield* bootServer({
      folder: yield* makeFaultFolder,
      jobs: { one: [{ limit: 10 }, { say: "finished" }] },
      settings: { autoResumeLimitedThreads: true },
      extend: (context) =>
        Effect.sync(() => {
          settings = Context.get(context, ServerSettings.ServerSettingsService);
        }),
    });
    const resumes = Effect.fnUntraced(function* () {
      yield* server.settle(8);
      return (yield* server.projections.getThreadShell(chat))?.limitRecovery?.autoResume;
    });
    const set = (autoResumeLimitedThreads: boolean) =>
      settings.updateSettings({ autoResumeLimitedThreads });
    yield* createProject(server);
    yield* server.send(createThread(chat));
    yield* server.send(userMessage(chat, ask("one")));
    assert.isTrue(yield* resumes());
    yield* set(false);
    // The banner offers "Resume at reset" again instead of "Cancel auto-resume".
    assert.isFalse(yield* resumes());
    if (again === "settled") {
      yield* server.send({
        type: "thread.settle",
        commandId: CommandId.make("settle"),
        threadId: chat,
      });
      yield* server.send({
        type: "thread.unsettle",
        commandId: CommandId.make("unsettle"),
        threadId: chat,
        reason: "user",
      });
    }
    if (again === "after") yield* TestClock.adjust("15 minutes");
    yield* set(true);
    assert.equal(yield* resumes(), again === "before");
    yield* TestClock.adjust("15 minutes");
    yield* server.settle(8);
    const { runs } = yield* server.projections.getThreadRecords(chat, ["runs"]);
    assert.deepEqual(
      runs.map((run) => run.status),
      again === "before" ? ["failed", "completed"] : ["failed"],
    );
  }).pipe(Effect.scoped),
);

it.effect.each([true, false])(
  "changing only the snooze leaves the resume up to settings (initially %s)",
  (enabled) =>
    Effect.gen(function* () {
      const chat = ThreadId.make("thread:snooze-only");
      const server = yield* bootServer({
        folder: yield* makeFaultFolder,
        jobs: { one: [{ limit: 10 }, { say: "finished" }] },
        settings: { autoResumeLimitedThreads: enabled },
      });
      const settings = Context.get(server.context, ServerSettings.ServerSettingsService);
      yield* createProject(server);
      yield* server.send(createThread(chat));
      yield* server.send(userMessage(chat, ask("one")));
      yield* server.settle(8);
      const shell = (yield* server.projections.getThreadShell(chat))!;
      yield* server.dispatch({
        type: "thread.metadata.update",
        threadId: chat,
        commandId: CommandId.make("only-snooze"),
        limitRecovery: {
          runId: shell.latestRunId!,
          resetAt: shell.usageLimitResetAt!,
          snooze: true,
        },
      });
      yield* settings.updateSettings({ autoResumeLimitedThreads: !enabled });
      yield* server.settle(8);
      const recovery = (yield* server.projections.getThreadShell(chat))?.limitRecovery;
      assert.isTrue(recovery?.snooze);
      assert.equal(recovery?.autoResume, !enabled);
    }).pipe(Effect.scoped),
);

it.effect("a late settings sweep cannot undo Resume at reset, even across two restarts", () =>
  Effect.gen(function* () {
    const chat = ThreadId.make("thread:manual-resume");
    const options = {
      folder: yield* makeFaultFolder,
      jobs: { one: [{ limit: 10 }, { say: "finished" }] },
      settings: { autoResumeLimitedThreads: false },
    };
    const server = yield* bootServer({ ...options, settings: { autoResumeLimitedThreads: true } });
    const settings = Context.get(server.context, ServerSettings.ServerSettingsService);
    yield* createProject(server);
    yield* server.send(createThread(chat));
    yield* server.send(userMessage(chat, ask("one")));
    yield* server.settle(8);
    for (let i = 0; i < 10; i++) {
      const enabled = i % 2 === 1;
      yield* settings.updateSettings({ autoResumeLimitedThreads: enabled });
      yield* server.settle(8);
      assert.equal(
        (yield* server.projections.getThreadShell(chat))?.limitRecovery?.autoResume,
        enabled,
      );
    }
    yield* settings.updateSettings(options.settings);
    const shell = (yield* server.projections.getThreadShell(chat))!;
    const delayed = limitRecoveryCommand(shell, false, yield* Clock.currentTimeMillis);
    assert.equal(delayed?.type, "thread.metadata.update");
    yield* server.send({
      type: "thread.metadata.update",
      commandId: CommandId.make("manual"),
      threadId: chat,
      limitRecovery: {
        runId: shell.latestRunId!,
        resetAt: shell.usageLimitResetAt!,
        autoResume: true,
      },
    });
    yield* server.send(delayed!);
    assert.equal(
      (yield* server.projections.getThreadShell(chat))?.limitRecovery?.requestId,
      "manual",
    );
    const next = yield* bootServer({ ...options, from: yield* server.kill });
    const restarted = yield* bootServer({ ...options, from: yield* next.stop });
    yield* TestClock.adjust("11 minutes");
    yield* restarted.settle(20);
    const { runs } = yield* restarted.projections.getThreadRecords(chat, ["runs"]);
    assert.deepEqual(
      runs.map((run) => run.status),
      ["failed", "completed"],
    );
  }).pipe(Effect.scoped),
);

it.effect.each([true, false])(
  "a restarted switch keeps the queue on the limited account (restart again: %s)",
  (again) =>
    Effect.gen(function* () {
      const chat = ThreadId.make("thread:limit-after-switch");
      const options = {
        folder: yield* makeFaultFolder,
        jobs: { one: [{ gate: "working" }, { say: "done" }], two: [{ say: "next" }] },
        settings: { autoResumeLimitedThreads: true },
      };
      const server = yield* bootServer(options);
      yield* createProject(server);
      yield* server.send(createThread(chat));
      yield* server.send(userMessage(chat, ask("one")));
      yield* server.settle(2);
      yield* server.dispatch({
        type: "provider.switch",
        commandId: CommandId.make("switch"),
        threadId: chat,
        modelSelection: accountB,
      });
      yield* server.send(userMessage(chat, ask("two"), "queue"));
      assert.isDefined((yield* server.projections.getThread(chat)).pendingAccountMove);
      server.world.state.resetAt.set(
        accountB.instanceId,
        DateTime.add(yield* DateTime.now, { minutes: 5 }),
      );
      const started = yield* bootServer({
        ...options,
        from: yield* server.stop,
        openGates: ["working"],
      });
      yield* started.settle(20);
      const waiting = yield* started.projections.getThreadShell(chat);
      assert.equal(waiting?.lastErrorClass, "usage_limit");
      assert.isTrue(waiting?.limitRecovery?.autoResume);
      assert.isFalse(started.world.state.prompts.some(({ text }) => text.includes(ask("two"))));
      const restarted = again
        ? yield* bootServer({ ...options, from: yield* started.kill })
        : started;
      yield* TestClock.adjust("6 minutes");
      yield* restarted.settle(20);
      // A restart during the limit holds user input until the owner resumes the queue.
      if (again) {
        const held = (yield* restarted.projections.getThreadRecords(chat, ["runs"])).runs.filter(
          (run) => run.status === "queued" && run.queueHeld,
        );
        assert.lengthOf(held, 1);
        yield* restarted.dispatch({
          type: "queue.resume",
          commandId: CommandId.make("resume"),
          threadId: chat,
        });
        yield* restarted.settle(20);
      }
      assert.deepEqual(
        restarted.world.state.prompts
          .filter(({ text }) => text.includes(ask("two")))
          .map(({ account }) => account),
        [accountB.instanceId],
      );
      assert.deepEqual(
        restarted.world.state.finished.map(({ job }) => job),
        ["one", "two"],
      );
    }).pipe(Effect.scoped),
);

it.effect("a chat whose account was turned off before its limit reset stops waiting", () =>
  Effect.gen(function* () {
    const chat = ThreadId.make("thread:limit");
    let settings!: ServerSettings.ServerSettingsService["Service"];
    const server = yield* bootServer({
      folder: yield* makeFaultFolder,
      jobs: { one: [{ limit: 10 }, { say: "finished" }] },
      settings: { autoResumeLimitedThreads: true },
      extend: (context) =>
        Effect.sync(() => {
          settings = Context.get(context, ServerSettings.ServerSettingsService);
        }),
    });
    const turnAccount = (enabled: boolean) =>
      settings.updateSettings({
        projectSettingsOverrides: {
          [faultProjectId]: { providerInstances: { [accountA.instanceId]: { enabled } } },
        },
      });
    yield* createProject(server);
    yield* server.send(createThread(chat));
    yield* server.send(userMessage(chat, ask("one")));
    yield* server.settle(8);
    yield* turnAccount(false);
    yield* TestClock.adjust("15 minutes");
    yield* server.settle(8);
    const waiting = yield* server.projections.getThreadShell(chat);
    assert.isFalse(waiting?.limitRecovery?.autoResume);
    // Turned on again later, it waits for its owner.
    yield* turnAccount(true);
    yield* server.settle(20);
    const { runs } = yield* server.projections.getThreadRecords(chat, ["runs"]);
    assert.deepEqual(
      runs.map((run) => run.status),
      ["failed"],
    );
  }).pipe(Effect.scoped),
);
