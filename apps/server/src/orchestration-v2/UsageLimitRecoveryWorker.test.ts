import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  type OrchestrationV2ServerCommand,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { assert, describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import type { ProjectionLimitRecoveryCandidate } from "./ProjectionStore.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import { layer, limitRecoveryCommand, makeSweep } from "./UsageLimitRecoveryWorker.ts";

const HOUR = 3_600_000;
const now = Date.parse("2026-10-30T16:40:00.000Z");

const stopped = (resetAt: string): ProjectionLimitRecoveryCandidate => ({
  id: ThreadId.make("thread-limit"),
  lineage: {
    parentThreadId: null,
    relationshipToParent: null,
    rootThreadId: ThreadId.make("thread-limit"),
  },
  creationSource: "web",
  status: "failed",
  lastErrorClass: "usage_limit",
  latestRunId: RunId.make("run-limit"),
  usageLimitResetAt: resetAt,
  archivedAt: null,
  settledOverride: null,
  pendingRuntimeRequest: null,
  latestRunCompletedAt: DateTime.makeUnsafe(Date.parse("2026-10-28T02:11:00.000Z")),
  updatedAt: DateTime.makeUnsafe(Date.parse("2026-10-28T02:11:00.000Z")),
  limitRecovery: null,
  snoozedUntil: null,
});

describe("usage-limit recovery", () => {
  it.effect("a busy chat holds up neither the other resets nor the next tick", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const locked = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const finished = yield* Deferred.make<void>();
      const starts: string[] = [];
      const resumed: string[] = [];
      const armed: string[] = [];
      const waiting = (name: string, offset: number) => {
        const resetAt = DateTime.formatIso(DateTime.makeUnsafe(now + offset));
        const runId = RunId.make(`run:${name}`);
        return {
          ...stopped(resetAt),
          id: ThreadId.make(name),
          latestRunId: runId,
          limitRecovery: { runId, resetAt, autoResume: true },
        };
      };
      const chats = [waiting("busy", 0), waiting("ready", 0), waiting("later", 5_000)];
      // This chat stopped and reached its reset between the first two checks.
      const missed = {
        ...waiting("missed", 4_000),
        latestRunCompletedAt: DateTime.makeUnsafe(now + 1_000),
        limitRecovery: null,
      };
      const worker = layer.pipe(
        Layer.provide(Scheduler.layer),
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getLimitRecoveryCandidates: (at) =>
                Effect.sync(() => [
                  ...chats.filter((chat) => !resumed.includes(chat.id)),
                  ...(DateTime.toEpochMillis(at.now) > now && !armed.length ? [missed] : []),
                ]),
            }),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              dispatch: (command) =>
                Effect.gen(function* () {
                  if (command.type === "thread.metadata.update") {
                    armed.push(command.threadId);
                    return { sequence: 1, storedEvents: [] };
                  }
                  if (command.type !== "message.dispatch")
                    return yield* Effect.die("unexpected command");
                  starts.push(command.threadId);
                  if (command.threadId === "busy") {
                    yield* Deferred.succeed(locked, undefined);
                    yield* Deferred.await(release);
                  }
                  resumed.push(command.threadId);
                  if (command.threadId === "busy") yield* Deferred.succeed(finished, undefined);
                  return { sequence: 1, storedEvents: [] };
                }),
            }),
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.succeed({
                ...DEFAULT_SERVER_SETTINGS,
                autoResumeLimitedThreads: true,
              }),
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        yield* Deferred.await(locked);
        yield* TestClock.adjust("10 seconds");
        assert.deepEqual(resumed, ["ready", "later"]);
        assert.deepEqual(starts, ["busy", "ready", "later"]);
        assert.deepEqual(armed, ["missed"]);
        yield* Deferred.succeed(release, undefined);
        yield* Deferred.await(finished);
        yield* TestClock.adjust("5 seconds");
        assert.deepEqual(resumed, ["ready", "later", "busy"]);
      }).pipe(Effect.provide(worker));
    }),
  );

  it("leaves a stop alone when its reset passed before auto-resume was turned on", () => {
    // Stopped Oct 27, reset Oct 28 8:00; the setting came on Oct 30.
    expect(limitRecoveryCommand(stopped("2026-10-28T12:00:00.000Z"), true, now)).toBeNull();
    expect(limitRecoveryCommand(stopped("2026-10-28T12:00:00.000Z"), true, now, true)).toBeNull();
  });

  it.each(["local", "remote"] as const)(
    "the blanket setting never arms a %s subagent; a resume the owner asked for still runs",
    (kind) => {
      const resetAt = DateTime.formatIso(DateTime.makeUnsafe(now + HOUR));
      const base = stopped(resetAt);
      const thread: ProjectionLimitRecoveryCandidate = {
        ...base,
        creationSource: kind === "local" ? "mcp" : "server",
        lineage: {
          ...base.lineage,
          relationshipToParent: "subagent",
          parentThreadId: ThreadId.make("parent"),
        },
      };
      expect(limitRecoveryCommand(thread, true, now)).toBeNull();
      expect(limitRecoveryCommand(thread, true, now, true)).toMatchObject({
        limitRecovery: { autoResume: false, snooze: true },
      });
      expect(
        limitRecoveryCommand(
          { ...thread, limitRecovery: { runId: thread.latestRunId!, resetAt, autoResume: true } },
          false,
          now + HOUR,
        ),
      ).toMatchObject({
        type: "message.dispatch",
        usageLimitContinuationOfRunId: thread.latestRunId,
      });
    },
  );

  it("what the setting armed follows the setting until the reset, and a person's choice does not", () => {
    const resetAt = DateTime.formatIso(DateTime.makeUnsafe(now + HOUR));
    const thread = stopped(resetAt);
    const runId = thread.latestRunId!;
    const first = limitRecoveryCommand(thread, true, now)!;
    for (const armed of [first.commandId, CommandId.make(`delegated-reset:${runId}`)]) {
      const ids = new Set<string>([armed]);
      let recovery = { runId, resetAt, autoResume: true, requestId: armed };
      for (const on of [false, true, false, true]) {
        const change = limitRecoveryCommand({ ...thread, limitRecovery: recovery }, on, now)!;
        expect(change).toMatchObject({
          type: "thread.metadata.update",
          limitRecovery: { runId, resetAt, autoResume: on, snooze: false },
        });
        // A command id used twice would only repeat its first answer.
        expect(ids).not.toContain(change.commandId);
        ids.add(change.commandId);
        recovery = { runId, resetAt, autoResume: on, requestId: change.commandId };
        expect(
          limitRecoveryCommand({ ...thread, limitRecovery: recovery }, on, now),
          "nothing more to change",
        ).toBeNull();
      }
      const waiting = { ...thread, limitRecovery: recovery };
      expect(limitRecoveryCommand(waiting, true, now + HOUR)?.type).toBe("message.dispatch");
      // Off at the reset: it is called off for good, also when the setting comes back later.
      const off = limitRecoveryCommand(waiting, false, now + HOUR)!;
      expect(off).toMatchObject({ limitRecovery: { autoResume: false } });
      const calledOff = { ...recovery, autoResume: false, requestId: off.commandId };
      expect(
        limitRecoveryCommand({ ...thread, limitRecovery: calledOff }, true, now + 99 * HOUR),
      ).toBeNull();
    }
    const owner = { runId, resetAt, autoResume: true, requestId: CommandId.make("owner") };
    const chosen = { ...thread, limitRecovery: owner };
    expect(limitRecoveryCommand(chosen, false, now)).toBeNull();
    expect(limitRecoveryCommand(chosen, false, now + HOUR)?.type).toBe("message.dispatch");
    const cancelled = { ...thread, limitRecovery: { ...owner, autoResume: false } };
    expect(limitRecoveryCommand(cancelled, true, now)).toBeNull();
  });

  it("calls a stop off when the setting went off before the server could note the resume", () => {
    const resetAt = DateTime.formatIso(DateTime.makeUnsafe(now + HOUR));
    const thread = { ...stopped(resetAt), autoResumeAtLimit: true as const };
    for (const at of [now, now + 9 * HOUR]) {
      const off = limitRecoveryCommand(thread, false, at)!;
      expect(off).toMatchObject({ limitRecovery: { autoResume: false, snooze: false } });
      const limitRecovery = {
        runId: thread.latestRunId!,
        resetAt,
        autoResume: false,
        requestId: off.commandId,
      };
      // Turned on again days later.
      expect(limitRecoveryCommand({ ...thread, limitRecovery }, true, now + 99 * HOUR)).toBeNull();
    }
  });

  it("turning auto-resume on also reaches a chat that was only snoozed, and wakes none again", () => {
    const resetMs = now + HOUR;
    const resetAt = DateTime.formatIso(DateTime.makeUnsafe(resetMs));
    const thread = stopped(resetAt);
    const arm = limitRecoveryCommand(thread, false, now, true)!;
    expect(arm).toMatchObject({ limitRecovery: { autoResume: false, snooze: true } });
    const limitRecovery = {
      runId: thread.latestRunId!,
      resetAt,
      autoResume: false,
      snooze: true,
      requestId: arm.commandId,
    };
    const snoozed = { ...thread, limitRecovery, snoozedUntil: DateTime.makeUnsafe(resetMs) };
    expect(limitRecoveryCommand(snoozed, true, now, true)).toMatchObject({
      limitRecovery: { autoResume: true, snooze: true },
    });
    // Its owner woke it in the chat list meanwhile.
    expect(limitRecoveryCommand({ ...snoozed, snoozedUntil: null }, true, now, true)).toMatchObject(
      { limitRecovery: { autoResume: true, snooze: false } },
    );
  });

  it.effect.each([
    ["resumes once", true],
    ["stays stopped, as the setting was off then,", false],
  ] as const)(
    "a chat that hit its limit just before the computer slept past the reset %s",
    ([, wasOn]) =>
      Effect.gen(function* () {
        const sleepsAt = Date.parse("2026-10-30T01:00:00.000Z");
        const at = (ms: number) => DateTime.makeUnsafe(ms);
        const resetAt = DateTime.formatIso(at(sleepsAt + 4 * HOUR));
        let chat: ProjectionLimitRecoveryCandidate | null = null;
        let settings = { ...DEFAULT_SERVER_SETTINGS, autoResumeLimitedThreads: wasOn };
        const commands: OrchestrationV2ServerCommand[] = [];
        const sweep = yield* makeSweep.pipe(
          Effect.provide(
            Layer.mergeAll(
              // The query itself is covered in ProjectionStore.test.ts.
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getLimitRecoveryCandidates: () => Effect.succeed(chat === null ? [] : [chat]),
              }),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                dispatch: (command) =>
                  Effect.sync(() => {
                    commands.push(command);
                    return { sequence: 1, storedEvents: [] };
                  }),
              }),
              Layer.mock(ServerSettings.ServerSettingsService)({
                getSettings: Effect.sync(() => settings),
              }),
            ),
          ),
        );
        yield* TestClock.setTime(sleepsAt - 3_000);
        yield* sweep();
        const stoppedAt = at(sleepsAt - 1_000);
        chat = { ...stopped(resetAt), latestRunCompletedAt: stoppedAt, updatedAt: stoppedAt };
        settings = { ...settings, autoResumeLimitedThreads: true };
        // Awake again an hour after the reset.
        yield* TestClock.setTime(sleepsAt + 5 * HOUR);
        yield* sweep();
        if (!wasOn) {
          yield* sweep();
          assert.deepEqual(commands, []);
          return;
        }
        const [arm] = commands;
        assert.strictEqual(arm?.type, "thread.metadata.update");
        if (arm?.type !== "thread.metadata.update" || !arm.limitRecovery) return;
        assert.isTrue(arm.limitRecovery.autoResume);
        assert.isFalse(arm.limitRecovery.snooze);
        const { runId } = arm.limitRecovery;
        const recovery = { runId, resetAt, autoResume: true, requestId: arm.commandId };
        chat = { ...chat, limitRecovery: recovery };
        yield* TestClock.adjust("5 seconds");
        yield* sweep();
        assert.deepEqual(
          commands.map(({ type }) => type),
          ["thread.metadata.update", "message.dispatch"],
        );
      }),
  );

  it("arms a chat that is still waiting for its reset", () => {
    const resetAt = DateTime.formatIso(DateTime.makeUnsafe(now + 2 * HOUR));
    expect(limitRecoveryCommand(stopped(resetAt), true, now)).toMatchObject({
      type: "thread.metadata.update",
      limitRecovery: { resetAt, autoResume: true },
    });
  });
});
