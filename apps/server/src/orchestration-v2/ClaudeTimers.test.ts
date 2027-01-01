import {
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadShell,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { TextWakeIsCurrent } from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { nextCronRun } from "../scheduling/nextCronRun.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ClaudeTimers from "./ClaudeTimers.ts";
import * as ClaudeTimerWorker from "./ClaudeTimerWorker.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const chat = ThreadId.make("chat");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const once = (id: string, at: number) => ({ id, at, prompt: `${id} prompt` });
const wakeup = (id: string, at: number) => ({ ...once(id, at), wakeup: true as const });
const hourly = (id: string, at: number) => ({ ...once(id, at), repeats: "0 * * * *" });

const layerFiles = ServerConfig.layerTest(process.cwd(), { prefix: "t3-claude-timers-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

/** The list as it is after a restart: nothing is left of the process that reported it. */
const restarted = (...timers: ReadonlyArray<ReturnType<typeof once>>) =>
  ClaudeTimers.makeTimers({ [chat]: timers }, () => undefined);
const ids = (due: ReadonlyArray<ClaudeTimers.DueTimer>) => due.map(({ timer }) => timer.id);

describe("ClaudeTimers", () => {
  it("leaves a timer to the process that has it, and takes it over when that process ends", () => {
    const timers = ClaudeTimers.makeTimers({}, () => undefined);
    const process = timers.session.open({ threadId: chat, resumes: false, nowMs: 0 });
    process.report([once("report", MINUTE), wakeup("look", MINUTE)]);
    assert.deepEqual(timers.due(HOUR), []);
    process.closed();
    assert.deepEqual(ids(timers.due(MINUTE - 1)), []);
    assert.deepEqual(ids(timers.due(MINUTE)), ["report", "look"]);
  });

  it("does not send what a resumed Claude brings back itself", () => {
    const timers = restarted(once("passed", 1), once("later", HOUR), hourly("hourly", HOUR));
    const process = timers.session.open({ threadId: chat, resumes: true, nowMs: MINUTE });
    assert.deepEqual(ids(timers.due(HOUR)), ["passed"]);
    // Its first turn is over: Claude names the two, and the passed one still waits to be sent.
    process.report([once("later", HOUR), hourly("hourly", HOUR)]);
    assert.deepEqual(ids(timers.due(HOUR)), ["passed"]);
    // One went off in Claude, the other one was deleted there.
    process.report([]);
    assert.deepEqual(Object.values(timers.all()).flat(), [once("passed", 1)]);
  });

  it("keeps the whole prompt of a timer that a resumed Claude reports cut", () => {
    const timers = restarted({ ...hourly("hourly", HOUR), prompt: "All of it." });
    const process = timers.session.open({ threadId: chat, resumes: true, nowMs: 0 });
    process.report([{ ...hourly("hourly", 2 * HOUR), prompt: "All… [+6 chars]" }]);
    assert.deepEqual(Object.values(timers.all()).flat(), [
      { ...hourly("hourly", 2 * HOUR), prompt: "All of it.", expiresAt: 7 * 24 * HOUR },
    ]);
  });

  it("sends Claude's mark for a loop without a task as words", () => {
    const text = (prompt: string) =>
      ClaudeTimerWorker.timerCommand({ threadId: chat, timer: { ...wakeup("look", 1), prompt } }, 1)
        .text;
    assert.equal(text("<<autonomous-loop-dynamic>>"), "Next check of the autonomous loop.");
    assert.equal(text("<<autonomous-loop>>"), "Next check of the autonomous loop.");
    assert.equal(text("/loop check the deploy"), "/loop check the deploy");
  });

  it("a process that starts a new conversation brings nothing back", () => {
    const timers = restarted(once("later", HOUR));
    timers.session.open({ threadId: chat, resumes: false, nowMs: MINUTE });
    assert.deepEqual(ids(timers.due(HOUR)), ["later"]);
  });

  it("a wake-up from before a restart goes off unless a new one or the agent's stop replaces it", () => {
    for (const [reports, left] of [
      [[], ["old"]],
      [[wakeup("new", 2 * HOUR)], []],
      ["stop", []],
    ] as const) {
      const timers = restarted(wakeup("old", HOUR));
      const process = timers.session.open({ threadId: chat, resumes: true, nowMs: 0 });
      if (reports === "stop") process.stopWakeup();
      process.report(reports === "stop" ? [] : reports);
      assert.deepEqual(ids(timers.due(HOUR)), [...left]);
    }
  });

  it("an older process that ends late changes nothing for the one that replaced it", () => {
    const timers = restarted();
    const first = timers.session.open({ threadId: chat, resumes: true, nowMs: 0 });
    const second = timers.session.open({ threadId: chat, resumes: true, nowMs: 0 });
    second.report([once("report", MINUTE)]);
    first.report([]);
    first.closed();
    assert.deepEqual(timers.due(HOUR), []);
    assert.lengthOf(Object.values(timers.all()).flat(), 1);
  });

  it("a late Stop hook cannot revive a cancelled timer", () => {
    const timers = restarted(once("gone", MINUTE));
    const process = timers.session.open({ threadId: chat, resumes: true, nowMs: 0 });
    timers.session.forget(chat);
    process.report([once("gone", MINUTE)]);
    process.closed();
    assert.deepEqual(timers.all(), {});
  });

  it("a settled chat that goes on in the same process keeps its next timer", () => {
    const timers = restarted();
    const process: ClaudeTimers.ClaudeTimerProcess = timers.session.open({
      threadId: chat,
      resumes: false,
      nowMs: 0,
    });
    process.report([once("old", MINUTE)]);
    timers.session.forget(chat);
    process.report([once("old", MINUTE)]);
    assert.deepEqual(timers.all(), {});
    process.used!();
    process.report([once("new", HOUR)]);
    assert.deepEqual(timers.due(HOUR), []);
    process.closed();
    assert.deepEqual(ids(timers.due(HOUR)), ["new"]);
    // A process that is gone, or that another one replaced, stays out.
    timers.session.forget(chat);
    process.used!();
    const next = timers.session.open({ threadId: chat, resumes: true, nowMs: HOUR });
    process.used!();
    process.report([once("stale", 2 * HOUR)]);
    next.report([once("fresh", 2 * HOUR)]);
    assert.deepEqual(
      timers.all()[chat]!.map(({ id }) => id),
      ["fresh"],
    );
  });

  it("Stop ends them, and one that repeats skips the times the computer was off", () => {
    const timers = restarted(hourly("hourly", HOUR));
    const [due] = timers.due(5.5 * HOUR);
    timers.sent(due!, 5.5 * HOUR);
    assert.deepEqual(timers.due(6 * HOUR - 1), []);
    assert.deepEqual(ids(timers.due(6 * HOUR)), ["hourly"]);
    timers.session.forget(chat);
    assert.deepEqual(timers.due(99 * HOUR), []);
    assert.deepEqual(timers.all(), {});
  });

  it("reads cron fields, and a date that never comes as none", () => {
    assert.equal(nextCronRun("30 * * * *", 0), 30 * MINUTE);
    assert.isNull(nextCronRun("not cron", 0));
    assert.isNull(nextCronRun("0 0 31 2 *", 0));
  });

  it("a clock correction during dispatch never replays the previous hour", () => {
    const timers = restarted(hourly("hourly", 3 * HOUR));
    const [due] = timers.due(3 * HOUR);
    timers.sent(due!, HOUR);
    assert.deepEqual(timers.due(3 * HOUR), []);
    assert.deepEqual(ids(timers.due(4 * HOUR)), ["hourly"]);
  });

  it("a resumed job expires seven days after the first report, with one final wake", () => {
    const week = 7 * 24 * HOUR;
    const original = restarted();
    original.session
      .open({ threadId: chat, resumes: false, nowMs: 0 })
      .report([hourly("poll", HOUR)]);
    const timers = ClaudeTimers.makeTimers(original.all(), () => undefined);
    const process = timers.session.open({ threadId: chat, resumes: true, nowMs: week - HOUR });
    process.report([hourly("poll", week)]);
    process.closed();
    const [last] = timers.due(week + MINUTE);
    assert.equal(last?.timer.id, "poll");
    timers.sent(last!, week + MINUTE);
    assert.deepEqual(timers.all(), {});
  });

  const layerServer = (input: {
    readonly commands: Array<OrchestrationV2ServerCommand>;
    readonly dispatch?: Effect.Effect<void>;
    readonly shell?: Record<string, unknown> | null;
    readonly driver?: string;
    readonly queued?: () => ReadonlyArray<string>;
    readonly beforeRead?: () => void;
  }) =>
    ClaudeTimerWorker.layer.pipe(
      Layer.provideMerge(ClaudeTimers.layer),
      Layer.provide(Scheduler.layer),
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThreadRecords: () =>
              Effect.succeed({
                runs:
                  input.queued?.().map((userMessageId) => ({ userMessageId, status: "queued" })) ??
                  [],
              } as unknown as ProjectionStore.ProjectionRecords<ProjectionStore.ProjectionRecordField>),
            getThreadShell: () => {
              input.beforeRead?.();
              return Effect.succeed(
                input.shell === null
                  ? null
                  : ({
                      providerInstanceId: ProviderInstanceId.make("claude"),
                      deletedAt: null,
                      archivedAt: null,
                      settledOverride: null,
                      ...input.shell,
                    } as unknown as OrchestrationV2ThreadShell),
              );
            },
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({
            dispatch: (command) =>
              Effect.gen(function* () {
                if (input.dispatch) yield* input.dispatch;
                // The orchestrator asks again after acquiring the chat's lock.
                if (!(yield* TextWakeIsCurrent)()) return { sequence: 0, storedEvents: [] };
                input.commands.push(command);
                return { sequence: 1, storedEvents: [] };
              }),
          }),
          Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
            getInstance: () =>
              Effect.succeed({ driverKind: input.driver ?? "claudeAgent" } as ProviderInstance),
          }),
        ),
      ),
    );

  it.effect("sends a wake-up once after restarts, however often the server stops", () =>
    Effect.gen(function* () {
      const commands: Array<OrchestrationV2ServerCommand> = [];
      const server = <A, E>(
        use: Effect.Effect<A, E, ClaudeTimers.ClaudeTimers>,
        input: Partial<Parameters<typeof layerServer>[0]> = {},
      ) => use.pipe(Effect.provide(layerServer({ commands, ...input })), Effect.scoped);
      yield* server(
        Effect.gen(function* () {
          const timers = yield* ClaudeTimers.ClaudeTimers;
          timers.session
            .open({ threadId: chat, resumes: false, nowMs: 0 })
            .report([wakeup("look", 30 * MINUTE)]);
        }),
      );
      // Restarted before it is due, and off when it is.
      yield* server(TestClock.adjust("20 minutes"));
      assert.deepEqual(commands, []);
      yield* TestClock.adjust("100 minutes");
      yield* server(TestClock.adjust("10 seconds"));
      assert.lengthOf(commands, 1);
      const [command] = commands;
      assert.equal(command?.type, "message.dispatch");
      if (command?.type !== "message.dispatch") return;
      assert.equal(command.text, "look prompt");
      assert.equal(command.notification?.summary, "Scheduled wake-up, 1h 30m late");
      assert.equal(command.commandId, `claude-timer:chat:look:${30 * MINUTE}`);
      yield* server(TestClock.adjust("1 hour"));
      assert.lengthOf(commands, 1);
    }).pipe(Effect.provide(layerFiles)),
  );

  it.effect("an hour behind a busy chat leaves one queued message per repeating job", () =>
    Effect.gen(function* () {
      const commands: Array<OrchestrationV2ServerCommand> = [];
      const queued = () =>
        commands.flatMap((c) => (c.type === "message.dispatch" ? [c.messageId] : []));
      yield* Effect.gen(function* () {
        const timers = yield* ClaudeTimers.ClaudeTimers;
        const process = timers.session.open({ threadId: chat, resumes: false, nowMs: 0 });
        process.report(
          ["poll", "poll2"].map((id) => ({ ...once(id, MINUTE), repeats: "* * * * *" })),
        );
        process.closed();
        yield* TestClock.adjust("1 hour");
        assert.lengthOf(commands, 2);
        commands.length = 0;
        yield* TestClock.adjust("1 minute");
        assert.lengthOf(commands, 2);
      }).pipe(Effect.provide(layerServer({ commands, queued })), Effect.scoped);
    }).pipe(Effect.provide(layerFiles)),
  );

  it.effect.each(["during lookup", "under the lock"])(
    "resuming %s leaves the timer to Claude",
    (when) =>
      Effect.gen(function* () {
        const commands: Array<OrchestrationV2ServerCommand> = [];
        let resume: () => void = () => {};
        yield* Effect.gen(function* () {
          const timers = yield* ClaudeTimers.ClaudeTimers;
          const process = timers.session.open({ threadId: chat, resumes: false, nowMs: 0 });
          process.report([hourly("hourly", MINUTE)]);
          process.closed();
          resume = () => timers.session.open({ threadId: chat, resumes: true, nowMs: MINUTE });
          yield* TestClock.adjust("1 minute");
          assert.deepEqual(commands, []);
          assert.equal(timers.all()[chat]?.[0]?.at, MINUTE);
        }).pipe(
          Effect.provide(
            layerServer({
              commands,
              ...(when === "during lookup"
                ? { beforeRead: () => resume() }
                : { dispatch: Effect.sync(() => resume()) }),
            }),
          ),
          Effect.scoped,
        );
      }).pipe(Effect.provide(layerFiles)),
  );

  it.effect("restarting weeks later does not wake a chat for an expired recurring job", () =>
    Effect.gen(function* () {
      const commands: Array<OrchestrationV2ServerCommand> = [];
      yield* Effect.gen(function* () {
        const timers = yield* ClaudeTimers.ClaudeTimers;
        timers.session
          .open({ threadId: chat, resumes: false, nowMs: 0 })
          .report([hourly("poll", HOUR)]);
      }).pipe(Effect.provide(layerServer({ commands })), Effect.scoped);
      yield* TestClock.adjust("21 days");
      yield* Effect.gen(function* () {
        const timers = yield* ClaudeTimers.ClaudeTimers;
        yield* TestClock.adjust("10 seconds");
        assert.isEmpty(commands);
        assert.deepEqual(timers.all(), {});
      }).pipe(Effect.provide(layerServer({ commands })), Effect.scoped);
    }).pipe(Effect.provide(layerFiles)),
  );

  it.effect("sends a timer that came due during an import once the chat is complete", () =>
    Effect.gen(function* () {
      const commands: Array<OrchestrationV2ServerCommand> = [];
      const shell: { moveImport?: object } = { moveImport: {} };
      yield* Effect.gen(function* () {
        const timers = yield* ClaudeTimers.ClaudeTimers;
        const process = timers.session.open({ threadId: chat, resumes: false, nowMs: 0 });
        process.report([once("look", MINUTE)]);
        process.closed();
        yield* TestClock.adjust("1 minute");
        assert.isEmpty(commands);
        delete shell.moveImport;
        yield* TestClock.adjust("10 seconds");
        assert.lengthOf(commands, 1);
      }).pipe(Effect.provide(layerServer({ commands, shell })), Effect.scoped);
    }).pipe(Effect.provide(layerFiles)),
  );

  it.effect("tries again after a failed write, on time and without a second copy", () =>
    Effect.gen(function* () {
      const commands: Array<OrchestrationV2ServerCommand> = [];
      let tries = 0;
      const dispatch = Effect.suspend(() =>
        ++tries === 1 ? Effect.die(new Error("disk is full")) : Effect.void,
      );
      yield* Effect.gen(function* () {
        const timers = yield* ClaudeTimers.ClaudeTimers;
        const process = timers.session.open({ threadId: chat, resumes: false, nowMs: 0 });
        process.report([once("report", MINUTE)]);
        process.closed();
        yield* TestClock.adjust("59 seconds");
        assert.equal(tries, 0);
        yield* TestClock.adjust("1 minute");
        assert.equal(tries, 2);
        assert.lengthOf(commands, 1);
        assert.deepEqual(timers.all(), {});
      }).pipe(Effect.provide(layerServer({ commands, dispatch })), Effect.scoped);
    }).pipe(Effect.provide(layerFiles)),
  );

  it.effect.each([
    ["deleted", null, undefined],
    ["archived", { archivedAt: 1 }, undefined],
    ["moved to another computer", { movedTo: { threadId: "new" } }, undefined],
    ["settled", { settledOverride: "settled" }, undefined],
    ["moved to Codex", {}, "codex"],
  ] as const)("wakes no chat that was %s", ([, shell, driver]) =>
    Effect.gen(function* () {
      const commands: Array<OrchestrationV2ServerCommand> = [];
      yield* Effect.gen(function* () {
        const timers = yield* ClaudeTimers.ClaudeTimers;
        const process = timers.session.open({ threadId: chat, resumes: false, nowMs: 0 });
        process.report([hourly("hourly", MINUTE)]);
        process.closed();
        yield* TestClock.adjust("2 hours");
        assert.deepEqual(commands, []);
        assert.deepEqual(timers.all(), {});
      }).pipe(
        Effect.provide(layerServer({ commands, shell, ...(driver && { driver }) })),
        Effect.scoped,
      );
    }).pipe(Effect.provide(layerFiles)),
  );

  it.effect("one bad timer or chat does not erase the others, and saved prompts are private", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const file = `${stateDir}/claude-timers.json`;
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.writeFileString(
        file,
        JSON.stringify({
          version: 1,
          chats: { bad: null, [chat]: [{ id: "broken" }, once("ok", HOUR), null] },
        }),
      );
      yield* Effect.gen(function* () {
        const timers = yield* ClaudeTimers.ClaudeTimers;
        assert.deepEqual(timers.all(), { [chat]: [once("ok", HOUR)] });
        timers.session
          .open({ threadId: chat, resumes: false, nowMs: 0 })
          .report([once("new", MINUTE)]);
      }).pipe(Effect.provide(ClaudeTimers.layer), Effect.scoped);
      assert.equal((yield* fs.stat(file)).mode & 0o777, 0o600);
      assert.include(yield* fs.readFileString(file), "ok prompt");
    }).pipe(Effect.provide(layerFiles)),
  );

  it.effect("starts with a damaged list, which it keeps beside the new one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.writeFileString(`${stateDir}/claude-timers.json`, '{"version":1,"cha');
      const timers = yield* ClaudeTimers.ClaudeTimers.pipe(
        Effect.provide(layerServer({ commands: [] })),
        Effect.scoped,
      );
      assert.deepEqual(timers.all(), {});
      const kept = (yield* fs.readDirectory(stateDir)).filter((name) =>
        name.includes("unreadable"),
      );
      assert.lengthOf(kept, 1);
    }).pipe(Effect.provide(layerFiles)),
  );
});
