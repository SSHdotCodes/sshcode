import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { type OrchestrationV2ThreadShell, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as MonitorDelivery from "./MonitorDelivery.ts";
import * as MonitorService from "./MonitorService.ts";

it.live("delivers process output and exit through server notification wakes", () =>
  Effect.gen(function* () {
    const commands =
      yield* Queue.unbounded<Parameters<Orchestrator.OrchestratorV2["Service"]["dispatch"]>[0]>();
    yield* Effect.gen(function* () {
      const monitors = yield* MonitorService.MonitorService;
      yield* monitors.start({
        threadId: ThreadId.make("delivery"),
        command: "printf 'ready\\n'",
        description: "Service",
        cwd: process.cwd(),
        requestNamespace: "test",
      });
      // The process prints and exits at once, so its output rides with its end: one wake.
      const exit = yield* Queue.take(commands);
      expect(exit).toMatchObject({
        type: "message.dispatch",
        createdBy: "agent",
        creationSource: "server",
        dispatchMode: { type: "queue_after_active" },
        notification: {
          source: { kind: "monitor" },
          outcome: "completed",
          summary: "Service: exited with code 0",
          detail: "ready",
        },
      });
      if (exit.type === "message.dispatch")
        expect(exit.messageId).toMatch(/^message:monitor:0:monitor:/);
      expect(yield* Queue.size(commands)).toBe(0);
    }).pipe(
      Effect.provide(
        MonitorDelivery.layer.pipe(
          Layer.provideMerge(MonitorService.layer),
          Layer.provide(
            Layer.mock(Orchestrator.OrchestratorV2)({
              dispatch: (command) =>
                Queue.offer(commands, command).pipe(Effect.as({ sequence: 0, storedEvents: [] })),
              streamDomainEvents: Stream.never,
              getThreadShell: () => Effect.succeed(null),
            }),
          ),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// Codex never answers a message with half a character in it, so its chat would hang.
it.live("never cuts through an emoji in what an agent reads", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("emoji");
    const commands =
      yield* Queue.unbounded<Parameters<Orchestrator.OrchestratorV2["Service"]["dispatch"]>[0]>();
    yield* Effect.gen(function* () {
      const monitors = yield* MonitorService.MonitorService;
      yield* monitors.start({
        threadId,
        command: "printf x; printf '🚀%.0s' $(seq 5000); echo; sleep 600",
        description: "Service",
        cwd: process.cwd(),
        requestNamespace: "test",
      });
      const wake = yield* Queue.take(commands);
      if (wake.type !== "message.dispatch") throw new Error(wake.type);
      expect(wake.text).toContain("🚀🚀🚀");
      expect(wake.text.isWellFormed()).toBe(true);
      expect(wake.notification?.detail?.isWellFormed()).toBe(true);
      const [listed] = yield* monitors.list(threadId);
      expect(listed?.output).toContain("🚀🚀🚀");
      expect(listed?.output?.isWellFormed()).toBe(true);
      expect(listed?.lastEventSummary?.isWellFormed()).toBe(true);
    }).pipe(
      Effect.provide(
        MonitorDelivery.layer.pipe(
          Layer.provideMerge(MonitorService.layer),
          Layer.provide(
            Layer.mock(Orchestrator.OrchestratorV2)({
              dispatch: (command) =>
                Queue.offer(commands, command).pipe(Effect.as({ sequence: 0, storedEvents: [] })),
              streamDomainEvents: Stream.never,
              getThreadShell: () => Effect.succeed(null),
            }),
          ),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([false, true])(
  "holds an idle thread's output and delivers a compact wake (durable=%s)",
  (durable) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("held");
      const events = yield* Queue.unbounded<MonitorService.MonitorEvent>();
      const commands =
        yield* Queue.unbounded<Parameters<Orchestrator.OrchestratorV2["Service"]["dispatch"]>[0]>();
      let busy = false;
      let sequence = 0;
      const offer = (detail: string, outcome: "updated" | "completed" = "updated") => {
        const summary = outcome === "updated" ? "output" : "exited with code 0";
        return Queue.offer(events, {
          monitorId: "monitor:watch",
          durable,
          threadId,
          generation: 0,
          sequence: ++sequence,
          text: `Monitor "Watch" (monitor:watch): ${summary}\n${detail}`,
          notification: {
            source: { kind: "monitor" },
            outcome,
            summary: `Watch: ${summary}`,
            ...(detail ? { detail } : {}),
          },
        });
      };
      const detailOf = (
        command: Parameters<Orchestrator.OrchestratorV2["Service"]["dispatch"]>[0],
      ) => (command.type === "message.dispatch" ? command.notification?.detail : undefined);

      yield* Effect.gen(function* () {
        // A short job gets one wake even when its answer and exit arrive separately.
        yield* offer("ready");
        yield* TestClock.adjust("1 second");
        expect(yield* Queue.size(commands)).toBe(0);
        yield* offer("", "completed");
        expect(yield* Queue.take(commands)).toMatchObject({
          notification: { outcome: "completed", detail: "ready" },
        });
        yield* TestClock.adjust("2 seconds");
        expect(yield* Queue.size(commands)).toBe(0);

        // A continuing job reports its first progress after the exit grace.
        yield* offer("one");
        yield* TestClock.adjust("2 seconds");
        expect(detailOf(yield* Queue.take(commands))).toBe("one");

        // More output while the thread is idle waits out the interval, then goes as one wake.
        yield* offer("two");
        yield* offer("three");
        yield* TestClock.adjust("1 minute");
        expect(yield* Queue.size(commands)).toBe(0);
        yield* TestClock.adjust("1 minute");
        const combined = yield* Queue.take(commands);
        // A job's log has every line, so its wake shows the latest and says what it left out.
        const both = durable ? "[earlier matches in the log]\nthree" : "two\nthree";
        expect(detailOf(combined)).toBe(both);
        if (combined.type === "message.dispatch") {
          expect(combined.text).toBe(`Monitor "Watch" (monitor:watch): output\n${both}`);
          expect(combined.messageId).toBe("message:monitor:0:monitor:watch:5");
        }

        // A busy thread takes output at once as a steer.
        busy = true;
        yield* offer("four");
        expect(detailOf(yield* Queue.take(commands))).toBe("four");

        // Held output goes out with the monitor's end, at once.
        busy = false;
        yield* offer("five");
        yield* TestClock.adjust("10 seconds");
        expect(yield* Queue.size(commands)).toBe(0);
        const exitDetail = durable ? "Log: /tmp/output.log\nlast" : "";
        yield* offer(exitDetail, "completed");
        const end = yield* Queue.take(commands);
        expect(end).toMatchObject({
          notification: {
            outcome: "completed",
            summary: "Watch: exited with code 0",
            detail: durable ? `${exitDetail}\nfive` : "five",
          },
        });
      }).pipe(
        Effect.provide(
          MonitorDelivery.layer.pipe(
            Layer.provide(
              Layer.mock(MonitorService.MonitorService)({
                events: Stream.fromQueue(events),
                acknowledge: () => Effect.void,
                canDeliver: () => true,
                ownsCwd: () => false,
                hasOpenWork: () => true,
              }),
            ),
            Layer.provide(
              Layer.mock(Orchestrator.OrchestratorV2)({
                dispatch: (command) =>
                  Queue.offer(commands, command).pipe(Effect.as({ sequence: 0, storedEvents: [] })),
                streamDomainEvents: Stream.never,
                getThreadShell: () =>
                  Effect.succeed({
                    activeRunId: busy ? "run:busy" : null,
                  } as unknown as OrchestrationV2ThreadShell),
              }),
            ),
          ),
        ),
      );
    }).pipe(Effect.scoped),
);

it.effect("a stuck-job notice skips the idle hold and carries the output held before it", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("stuck");
    const events = yield* Queue.unbounded<MonitorService.MonitorEvent>();
    const commands =
      yield* Queue.unbounded<Parameters<Orchestrator.OrchestratorV2["Service"]["dispatch"]>[0]>();
    let sequence = 0;
    const offer = (summary: string, detail: string, urgent = false) =>
      Queue.offer(events, {
        monitorId: "monitor:train",
        threadId,
        generation: 0,
        sequence: ++sequence,
        ...(urgent ? { urgent } : {}),
        text: `Monitor "Train" (monitor:train): ${summary}${detail ? `\n${detail}` : ""}`,
        notification: {
          source: { kind: "monitor" },
          outcome: "updated",
          summary: `Train: ${summary}`,
          ...(detail ? { detail } : {}),
        },
      });
    yield* Effect.gen(function* () {
      yield* offer("output", "epoch 1");
      yield* TestClock.adjust("2 seconds");
      yield* Queue.take(commands);
      yield* offer("output", "retrying");
      yield* TestClock.adjust("10 seconds");
      expect(yield* Queue.size(commands)).toBe(0);
      yield* offer("still running, same error 4× in 9 min: OSError: disk full", "", true);
      const stuck = yield* Queue.take(commands);
      expect(stuck).toMatchObject({
        text: 'Monitor "Train" (monitor:train): still running, same error 4× in 9 min: OSError: disk full\nretrying',
        notification: {
          summary: "Train: still running, same error 4× in 9 min: OSError: disk full",
        },
      });
      // Ordinary output after it waits out the interval again.
      yield* offer("output", "epoch 2");
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.size(commands)).toBe(0);
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.take(commands)).toMatchObject({ notification: { detail: "epoch 2" } });
    }).pipe(
      Effect.provide(
        MonitorDelivery.layer.pipe(
          Layer.provide(
            Layer.mock(MonitorService.MonitorService)({
              events: Stream.fromQueue(events),
              acknowledge: () => Effect.void,
              canDeliver: () => true,
              ownsCwd: () => false,
              hasOpenWork: () => true,
            }),
          ),
          Layer.provide(
            Layer.mock(Orchestrator.OrchestratorV2)({
              dispatch: (command) =>
                Queue.offer(commands, command).pipe(Effect.as({ sequence: 0, storedEvents: [] })),
              streamDomainEvents: Stream.never,
              getThreadShell: () =>
                Effect.succeed({ activeRunId: null } as unknown as OrchestrationV2ThreadShell),
            }),
          ),
        ),
      ),
    );
  }).pipe(Effect.scoped),
);

it.effect("output nobody asked for wakes an idle chat less and less often", () =>
  Effect.gen(function* () {
    const events = yield* Queue.unbounded<MonitorService.MonitorEvent>();
    const wokenAt: number[] = [];
    let minute = 0;
    let sequence = 0;
    const offer = (threadId: string, detail: string, picked = false) =>
      Queue.offer(events, {
        monitorId: `monitor:${threadId}`,
        threadId: ThreadId.make(threadId),
        generation: 0,
        sequence: ++sequence,
        ...(picked ? { picked } : {}),
        text: `Monitor "Train": output\n${detail}`,
        notification: {
          source: { kind: "monitor" },
          outcome: "updated",
          summary: "Train: output",
          detail,
        },
      });
    const minutes = (count: number, print: (minute: number) => Effect.Effect<unknown>) =>
      Effect.gen(function* () {
        for (const end = minute + count; minute < end; minute += 1) {
          yield* print(minute);
          yield* TestClock.adjust("1 minute");
        }
      });
    yield* Effect.gen(function* () {
      yield* minutes(60, (at) => offer("chatty", `step ${at}`));
      expect(wokenAt).toEqual([0, 2, 6, 14, 24, 34, 44, 54]);
      // After a quiet spell the next line comes at once.
      yield* minutes(30, () => Effect.void);
      wokenAt.length = 0;
      yield* offer("chatty", "done with part 1");
      yield* minutes(1, () => Effect.void);
      expect(wokenAt).toEqual([90]);

      wokenAt.length = 0;
      yield* minutes(20, (at) => offer("asked", `epoch ${at}`, true));
      expect(wokenAt).toHaveLength(10);

      // The clock set back three hours holds nothing for three hours.
      yield* minutes(5, () => Effect.void);
      wokenAt.length = 0;
      const now = yield* Clock.currentTimeMillis;
      yield* TestClock.setTime(now - 3 * 60 * 60 * 1_000);
      yield* offer("asked", "after the clock changed", true);
      yield* minutes(3, () => Effect.void);
      expect(wokenAt).toHaveLength(1);
    }).pipe(
      Effect.provide(
        MonitorDelivery.layer.pipe(
          Layer.provide(
            Layer.mock(MonitorService.MonitorService)({
              events: Stream.fromQueue(events),
              acknowledge: () => Effect.void,
              canDeliver: () => true,
              ownsCwd: () => false,
              hasOpenWork: () => true,
            }),
          ),
          Layer.provide(
            Layer.mock(Orchestrator.OrchestratorV2)({
              dispatch: () =>
                Effect.sync(() => {
                  wokenAt.push(minute);
                  return { sequence: 0, storedEvents: [] };
                }),
              streamDomainEvents: Stream.never,
              getThreadShell: () =>
                Effect.succeed({ activeRunId: null } as unknown as OrchestrationV2ThreadShell),
            }),
          ),
        ),
      ),
    );
  }).pipe(Effect.scoped),
);

it.effect("a chat that cannot take its message yet holds up no other chat's monitors", () =>
  Effect.gen(function* () {
    const events = yield* Queue.unbounded<MonitorService.MonitorEvent>();
    const delivered = yield* Queue.unbounded<string>();
    const free = yield* Deferred.make<void>();
    const offer = (chat: string, sequence: number, outcome: "updated" | "completed") =>
      Queue.offer(events, {
        monitorId: `monitor:${chat}`,
        threadId: ThreadId.make(chat),
        generation: 0,
        sequence,
        text: `${chat} ${sequence}`,
        notification: { source: { kind: "monitor" }, outcome, summary: `${chat} ${sequence}` },
      });
    yield* Effect.gen(function* () {
      yield* offer("restoring", 1, "updated");
      yield* offer("restoring", 2, "completed");
      yield* offer("other", 1, "completed");
      expect(yield* Queue.take(delivered)).toBe("other 1");
      yield* Deferred.succeed(free, undefined);
      // Its own messages keep their order.
      expect(yield* Queue.take(delivered)).toBe("restoring 1");
      expect(yield* Queue.take(delivered)).toBe("restoring 2");
    }).pipe(
      Effect.provide(
        MonitorDelivery.layer.pipe(
          Layer.provide(
            Layer.mock(MonitorService.MonitorService)({
              events: Stream.fromQueue(events),
              canDeliver: () => true,
              acknowledge: () => Effect.void,
              ownsCwd: () => false,
              hasOpenWork: () => true,
            }),
          ),
          Layer.provide(
            Layer.mock(Orchestrator.OrchestratorV2)({
              dispatch: (command) =>
                Effect.gen(function* () {
                  if (command.type !== "message.dispatch") return { sequence: 0, storedEvents: [] };
                  if (command.threadId === "restoring") yield* Deferred.await(free);
                  yield* Queue.offer(delivered, command.text);
                  return { sequence: 0, storedEvents: [] };
                }),
              getThreadShell: () =>
                Effect.succeed({ activeRunId: "run" } as unknown as OrchestrationV2ThreadShell),
            }),
          ),
        ),
      ),
    );
  }).pipe(Effect.scoped),
);

it.effect("acknowledges a completion only once it is delivered, retrying a failed dispatch", () =>
  Effect.gen(function* () {
    const events = yield* Queue.unbounded<MonitorService.MonitorEvent>();
    const acknowledged: number[] = [];
    let failures = 2;
    let attempts = 0;
    yield* Effect.gen(function* () {
      yield* Queue.offer(events, {
        monitorId: "monitor:build",
        durable: true,
        threadId: ThreadId.make("retry"),
        generation: 0,
        sequence: 1,
        text: 'Monitor "Build" (monitor:build): exited with code 0',
        notification: {
          source: { kind: "monitor" },
          outcome: "completed",
          summary: "Build: exited with code 0",
        },
      });
      yield* Effect.yieldNow;
      // The first dispatch failed, so the saved completion must still be there.
      expect(attempts).toBe(1);
      expect(acknowledged).toEqual([]);
      yield* TestClock.adjust("2 seconds");
      expect(attempts).toBe(2);
      expect(acknowledged).toEqual([]);
      yield* TestClock.adjust("4 seconds");
      expect(attempts).toBe(3);
      expect(acknowledged).toEqual([1]);
    }).pipe(
      Effect.provide(
        MonitorDelivery.layer.pipe(
          Layer.provide(
            Layer.mock(MonitorService.MonitorService)({
              events: Stream.fromQueue(events),
              acknowledge: (event) => Effect.sync(() => void acknowledged.push(event.sequence)),
              canDeliver: () => true,
              ownsCwd: () => false,
              hasOpenWork: () => true,
            }),
          ),
          Layer.provide(
            Layer.mock(Orchestrator.OrchestratorV2)({
              dispatch: () =>
                Effect.suspend(() => {
                  attempts++;
                  return failures-- > 0
                    ? (Effect.fail({ _tag: "ProjectionBusy" }) as never)
                    : Effect.succeed({ sequence: 0, storedEvents: [] });
                }),
              streamDomainEvents: Stream.never,
              getThreadShell: () => Effect.succeed(null),
            }),
          ),
        ),
      ),
    );
  }).pipe(Effect.scoped),
);

it.effect("discards a failed monitor wake when Stop invalidates it during backoff", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("stopped");
    const events = yield* Queue.unbounded<MonitorService.MonitorEvent>();
    const attempts = yield* Queue.unbounded<void>();
    const acknowledged = yield* Queue.unbounded<number>();
    let generation = 0;
    yield* Effect.gen(function* () {
      yield* Queue.offer(events, {
        monitorId: "monitor:build",
        durable: true,
        threadId,
        generation,
        sequence: 1,
        text: "Build finished",
        notification: { source: { kind: "monitor" }, outcome: "completed", summary: "Done" },
      });
      yield* Queue.take(attempts);
      generation++;
      yield* TestClock.adjust("3 seconds");
      expect(yield* Queue.size(attempts)).toBe(0);
      expect(yield* Queue.take(acknowledged)).toBe(1);
    }).pipe(
      Effect.provide(
        MonitorDelivery.layer.pipe(
          Layer.provide(
            Layer.mock(MonitorService.MonitorService)({
              events: Stream.fromQueue(events),
              acknowledge: (event) => Queue.offer(acknowledged, event.sequence).pipe(Effect.asVoid),
              canDeliver: (event) => event.generation === generation,
              hasOpenWork: () => true,
              ownsCwd: () => false,
              recover: () => Effect.void,
            }),
          ),
          Layer.provide(
            Layer.mock(Orchestrator.OrchestratorV2)({
              getThreadShell: () => Effect.succeed(null),
              dispatch: () =>
                Queue.offer(attempts, undefined).pipe(
                  Effect.andThen(new Orchestrator.OrchestratorProjectionError({ threadId })),
                ),
            }),
          ),
        ),
      ),
    );
  }).pipe(Effect.scoped),
);

it.effect("delivers a monitor exit when storage recovers after the first seven attempts", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("monitor-storage-outage");
    const events = yield* Queue.unbounded<MonitorService.MonitorEvent>();
    const attempts = yield* Queue.unbounded<string>();
    const acknowledged = yield* Queue.unbounded<number>();
    let storageAvailable = false;
    yield* Effect.gen(function* () {
      yield* Queue.offer(events, {
        monitorId: "monitor:build",
        threadId,
        generation: 0,
        sequence: 1,
        text: "Build finished",
        notification: { source: { kind: "monitor" }, outcome: "completed", summary: "Done" },
      });
      const originalId = yield* Queue.take(attempts);
      // The initial dispatch and the next six retries all fail.
      yield* TestClock.adjust("2 minutes");
      expect(yield* Queue.size(attempts)).toBe(6);
      expect(yield* Queue.size(acknowledged)).toBe(0);
      storageAvailable = true;
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.takeAll(attempts)).toEqual(Array(7).fill(originalId));
      expect(yield* Queue.size(acknowledged)).toBe(1);
      expect(yield* Queue.take(acknowledged)).toBe(1);
    }).pipe(
      Effect.provide(
        MonitorDelivery.layer.pipe(
          Layer.provide(
            Layer.mock(MonitorService.MonitorService)({
              events: Stream.fromQueue(events),
              acknowledge: (event) => Queue.offer(acknowledged, event.sequence).pipe(Effect.asVoid),
              canDeliver: () => true,
              hasOpenWork: () => true,
              ownsCwd: () => false,
              recover: () => Effect.void,
            }),
          ),
          Layer.provide(
            Layer.mock(Orchestrator.OrchestratorV2)({
              getThreadShell: () => Effect.succeed(null),
              dispatch: (command) =>
                Queue.offer(attempts, command.commandId).pipe(
                  Effect.andThen(() =>
                    storageAvailable
                      ? Effect.succeed({ sequence: 0, storedEvents: [] })
                      : new Orchestrator.OrchestratorProjectionError({ threadId }),
                  ),
                ),
            }),
          ),
        ),
      ),
    );
  }).pipe(Effect.scoped),
);

it.effect("keeps retrying adoption after startup with a bounded delay", () =>
  Effect.gen(function* () {
    const attempts = yield* Queue.unbounded<number>();
    let count = 0;
    yield* Effect.gen(function* () {
      expect(yield* Queue.take(attempts)).toBe(1);
      yield* TestClock.adjust("5 seconds");
      expect(yield* Queue.take(attempts)).toBe(2);
      yield* TestClock.adjust("10 seconds");
      expect(yield* Queue.take(attempts)).toBe(3);
      yield* TestClock.adjust("20 seconds");
      expect(yield* Queue.take(attempts)).toBe(4);
      yield* TestClock.adjust("40 seconds");
      expect(yield* Queue.take(attempts)).toBe(5);
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.take(attempts)).toBe(6);
    }).pipe(
      Effect.provide(
        MonitorDelivery.layer.pipe(
          Layer.provide(
            Layer.mock(MonitorService.MonitorService)({
              events: Stream.never,
              hasOpenWork: () => true,
              ownsCwd: () => false,
              canDeliver: () => true,
              recover: () => Queue.offer(attempts, ++count).pipe(Effect.asVoid),
            }),
          ),
          Layer.provide(
            Layer.mock(Orchestrator.OrchestratorV2)({ getThreadShell: () => Effect.succeed(null) }),
          ),
        ),
      ),
    );
  }).pipe(Effect.scoped),
);

it.effect("after a restart only archived, deleted and restricted chats lose their monitors", () =>
  Effect.gen(function* () {
    const activeId = ThreadId.make("active");
    const archivedId = ThreadId.make("archived");
    const deletedId = ThreadId.make("deleted");
    const restrictedId = ThreadId.make("restricted");
    const planningId = ThreadId.make("planning");
    const missingId = ThreadId.make("missing");
    const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
      [
        activeId,
        {
          id: activeId,
          runtimeMode: "full-access",
          interactionMode: "default",
          archivedAt: null,
          deletedAt: null,
        } as unknown as OrchestrationV2ThreadShell,
      ],
      [
        archivedId,
        {
          id: archivedId,
          runtimeMode: "full-access",
          interactionMode: "default",
          archivedAt: "2026-11-23T00:00:00.000Z",
          deletedAt: null,
        } as unknown as OrchestrationV2ThreadShell,
      ],
      [
        deletedId,
        {
          id: deletedId,
          runtimeMode: "full-access",
          interactionMode: "default",
          archivedAt: null,
          deletedAt: "2026-11-23T00:00:00.000Z",
        } as unknown as OrchestrationV2ThreadShell,
      ],
      [
        planningId,
        {
          id: planningId,
          runtimeMode: "full-access",
          interactionMode: "plan",
          archivedAt: null,
          deletedAt: null,
        } as unknown as OrchestrationV2ThreadShell,
      ],
      [
        restrictedId,
        {
          id: restrictedId,
          runtimeMode: "approval-required",
          interactionMode: "default",
          archivedAt: null,
          deletedAt: null,
        } as unknown as OrchestrationV2ThreadShell,
      ],
    ]);
    const results = yield* Queue.unbounded<Record<string, MonitorService.MonitorRecoveryAccess>>();
    yield* Effect.gen(function* () {
      const observed = yield* Queue.take(results);
      expect(observed).toEqual({
        active: "ok",
        archived: "gone",
        deleted: "gone",
        restricted: "denied",
        planning: "ok",
        missing: "gone",
      });
    }).pipe(
      Effect.provide(
        MonitorDelivery.layer.pipe(
          Layer.provide(
            Layer.mock(MonitorService.MonitorService)({
              events: Stream.never,
              hasOpenWork: () => false,
              ownsCwd: () => false,
              canDeliver: () => true,
              recover: (access) =>
                Effect.gen(function* () {
                  const snapshot = {
                    active: yield* access(activeId),
                    archived: yield* access(archivedId),
                    deleted: yield* access(deletedId),
                    restricted: yield* access(restrictedId),
                    planning: yield* access(planningId),
                    missing: yield* access(missingId),
                  };
                  yield* Queue.offer(results, snapshot);
                }),
            }),
          ),
          Layer.provide(
            Layer.mock(Orchestrator.OrchestratorV2)({
              getThreadShell: (threadId) => Effect.succeed(shells.get(threadId) ?? null),
            }),
          ),
        ),
      ),
    );
  }).pipe(Effect.scoped),
);

it.effect.each([false, true])(
  "folds failed progress into the exit and retries only the exit (exit dispatch fails=%s)",
  (failExit) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("exit-during-progress-backoff");
      const events = yield* Queue.unbounded<MonitorService.MonitorEvent>();
      const attempts = yield* Queue.unbounded<number>();
      const acknowledged = yield* Queue.unbounded<ReadonlyArray<number>>();
      const progress: MonitorService.MonitorEvent = {
        monitorId: "monitor:build",
        threadId,
        generation: 0,
        sequence: 1,
        text: "Build: output\nready",
        notification: {
          source: { kind: "monitor" },
          outcome: "updated",
          summary: "Build: output",
          detail: "ready",
        },
      };
      let retry = false;
      const delivered: Array<string | undefined> = [];
      yield* Effect.gen(function* () {
        yield* Queue.offer(events, progress);
        yield* TestClock.adjust("2 seconds");
        expect(yield* Queue.take(attempts)).toBe(1);
        yield* Queue.offer(events, {
          ...progress,
          sequence: 2,
          text: "Build: exited",
          notification: {
            source: { kind: "monitor" },
            outcome: "completed",
            summary: "Build: exited",
          },
        });
        expect(yield* Queue.take(attempts)).toBe(2);
        if (failExit) expect(yield* Queue.size(acknowledged)).toBe(0);
        retry = true;
        yield* TestClock.adjust("2 seconds");
        expect(yield* Queue.clear(attempts)).toEqual(failExit ? [2] : []);
        expect(delivered).toEqual(["ready"]);
        expect(yield* Queue.takeAll(acknowledged)).toEqual([[1, 2]]);
      }).pipe(
        Effect.provide(
          MonitorDelivery.layer.pipe(
            Layer.provide(
              Layer.mock(MonitorService.MonitorService)({
                events: Stream.fromQueue(events),
                acknowledge: (event) =>
                  Queue.offer(acknowledged, event.sequences ?? [event.sequence]).pipe(
                    Effect.asVoid,
                  ),
                canDeliver: () => true,
                hasOpenWork: () => true,
                ownsCwd: () => false,
                recover: () => Effect.void,
              }),
            ),
            Layer.provide(
              Layer.mock(Orchestrator.OrchestratorV2)({
                getThreadShell: () => Effect.succeed(null),
                dispatch: (command) =>
                  Effect.gen(function* () {
                    if (command.type !== "message.dispatch")
                      return { sequence: 0, storedEvents: [] };
                    const updated = command.notification?.outcome === "updated";
                    const shouldFail = (updated || failExit) && !retry;
                    yield* Queue.offer(attempts, updated ? 1 : 2);
                    if (shouldFail)
                      return yield* new Orchestrator.OrchestratorProjectionError({ threadId });
                    delivered.push(command.notification?.detail);
                    return { sequence: 0, storedEvents: [] };
                  }),
              }),
            ),
          ),
        ),
      );
    }).pipe(Effect.scoped),
);

it.effect("a retry cannot present older progress as the latest monitor state", () =>
  Effect.gen(function* () {
    const events = yield* Queue.unbounded<MonitorService.MonitorEvent>();
    const attempted = yield* Queue.unbounded<number>();
    const delivered: string[] = [];
    const threadId = ThreadId.make("busy");
    let first = true;
    const send = (sequence: number) =>
      Queue.offer(events, {
        monitorId: "monitor:watch",
        generation: 0,
        sequence,
        threadId,
        text: "Progress " + sequence,
        notification: {
          source: { kind: "monitor" },
          outcome: "updated",
          summary: "Progress",
          detail: String(sequence),
        },
      });
    yield* Effect.gen(function* () {
      yield* send(1);
      yield* Queue.take(attempted);
      yield* send(2);
      yield* TestClock.adjust("4 seconds");
      expect(delivered).toEqual(["Progress 2", "[Earlier update #1, latest #2] Progress 1"]);
    }).pipe(
      Effect.provide(
        MonitorDelivery.layer.pipe(
          Layer.provide(
            Layer.mock(MonitorService.MonitorService)({
              events: Stream.fromQueue(events),
              acknowledge: () => Effect.void,
              canDeliver: () => true,
              ownsCwd: () => false,
              hasOpenWork: () => true,
              recover: () => Effect.void,
            }),
          ),
          Layer.provide(
            Layer.mock(Orchestrator.OrchestratorV2)({
              getThreadShell: () =>
                Effect.succeed({ activeRunId: "live" } as unknown as OrchestrationV2ThreadShell),
              dispatch: (command) =>
                Effect.gen(function* () {
                  yield* Queue.offer(attempted, 1);
                  if (first) {
                    first = false;
                    return yield* new Orchestrator.OrchestratorProjectionError({ threadId });
                  }
                  if (command.type === "message.dispatch") delivered.push(command.text);
                  return { sequence: 0, storedEvents: [] };
                }),
            }),
          ),
        ),
      ),
    );
  }).pipe(Effect.scoped),
);

it.effect(
  "nearby exits share a deadline, while failures, silence and Stop take effect at once",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("shared");
      const events = yield* Queue.unbounded<MonitorService.MonitorEvent>();
      const received: string[] = [];
      const acknowledged: string[] = [];
      let generation = 0;
      let busy = false;
      const end = (id: string, outcome: "completed" | "failed" | "updated" = "completed") =>
        Queue.offer(events, {
          monitorId: id,
          threadId,
          sequence: 1,
          generation,
          urgent: outcome === "updated",
          text: id,
          notification: { source: { kind: "monitor" }, outcome, summary: id },
        });
      const delivery = MonitorDelivery.layer.pipe(
        Layer.provide(
          Layer.mock(MonitorService.MonitorService)({
            events: Stream.fromQueue(events),
            recover: () => Effect.void,
            canDeliver: (event) => event.generation === generation,
            hasOpenWork: () => true,
            ownsCwd: () => false,
            acknowledge: (event) => Effect.sync(() => void acknowledged.push(event.monitorId)),
          }),
        ),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadShell: () =>
              Effect.succeed({
                activeRunId: busy ? "working" : null,
                pendingBackgroundTasks: [{ kind: "monitor", taskId: "app-monitor:other" }],
              } as unknown as OrchestrationV2ThreadShell),
            streamDomainEvents: Stream.never,
            dispatch: (command) =>
              Effect.sync(() => {
                if (command.type === "message.dispatch") received.push(command.text);
                return { sequence: 0, storedEvents: [] };
              }),
          }),
        ),
      );
      yield* Effect.gen(function* () {
        yield* end("first");
        yield* TestClock.adjust("1 second");
        yield* end("second");
        yield* TestClock.adjust("999 millis");
        expect(received).toEqual([]);
        expect(acknowledged).toEqual([]);
        yield* TestClock.adjust(1);
        expect(received).toEqual(["first", "second"]);
        for (const outcome of ["failed", "updated"] as const) {
          yield* end("before " + outcome);
          yield* TestClock.adjust("1 second");
          yield* end(outcome, outcome);
          yield* TestClock.adjust(0);
          expect(received.slice(-2)).toEqual(["before " + outcome, outcome]);
        }
        yield* end("stopped");
        yield* TestClock.adjust("1 second");
        generation++;
        yield* TestClock.adjust("1 second");
        expect(received).not.toContain("stopped");
        expect(acknowledged.at(-1)).toBe("stopped");
        busy = true;
        yield* end("busy");
        yield* TestClock.adjust(0);
        expect(received.at(-1)).toBe("busy");
        expect(received).toHaveLength(7);
      }).pipe(Effect.provide(delivery));
    }).pipe(Effect.scoped),
);

it.live("stopping a monitor does not wake an idle chat or leave held progress behind", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("stop-silent");
    const commands =
      yield* Queue.unbounded<Parameters<Orchestrator.OrchestratorV2["Service"]["dispatch"]>[0]>();
    const acknowledged = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const monitors = yield* MonitorService.MonitorService;
      const { monitorId } = yield* monitors.start({
        threadId,
        command: "printf 'still working\\n'; sleep 600",
        description: "Long build",
        cwd: process.cwd(),
        requestNamespace: "test",
      });
      expect(yield* monitors.stop(threadId, monitorId)).toBe(true);
      yield* Deferred.await(acknowledged);
      expect(yield* Queue.size(commands)).toBe(0);
      expect(monitors.hasOpenWork(threadId)).toBe(false);
    }).pipe(
      Effect.provide(
        MonitorDelivery.layer.pipe(
          Layer.provideMerge(
            Layer.effect(
              MonitorService.MonitorService,
              Effect.gen(function* () {
                const service = yield* MonitorService.MonitorService;
                return {
                  ...service,
                  acknowledge: (event) =>
                    service
                      .acknowledge(event)
                      .pipe(
                        Effect.tap(() =>
                          event.notification.outcome === "cancelled"
                            ? Deferred.succeed(acknowledged, undefined)
                            : Effect.void,
                        ),
                      ),
                };
              }),
            ).pipe(Layer.provide(MonitorService.layer)),
          ),
          Layer.provide(
            Layer.mock(Orchestrator.OrchestratorV2)({
              dispatch: (command) =>
                Queue.offer(commands, command).pipe(Effect.as({ sequence: 0, storedEvents: [] })),
              streamDomainEvents: Stream.never,
              getThreadShell: () =>
                Effect.succeed({ activeRunId: null } as unknown as OrchestrationV2ThreadShell),
            }),
          ),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([false, true])("Stop clears pending monitor output (whole chat %s)", (all) =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("stop-drops-held");
    let generation = 0;
    const events = yield* Queue.unbounded<MonitorService.MonitorEvent>();
    const attempted = yield* Queue.unbounded<number>();
    const acknowledged = yield* Queue.unbounded<ReadonlyArray<number>>();
    const dispatched: Array<string> = [];
    const base: Omit<MonitorService.MonitorEvent, "sequence" | "text" | "notification"> = {
      monitorId: "monitor:stopped",
      threadId,
      generation: 0,
    };
    yield* Effect.gen(function* () {
      // First progress fails and enters retry backoff.
      yield* Queue.offer(events, {
        ...base,
        sequence: 1,
        text: "Build: output\nstep 1",
        notification: {
          source: { kind: "monitor" },
          outcome: "updated",
          summary: "Build: output",
          detail: "step 1",
        },
      });
      yield* TestClock.adjust("2 seconds");
      expect(yield* Queue.take(attempted)).toBe(1);
      // Second progress is held on the idle interval timer.
      yield* Queue.offer(events, {
        ...base,
        sequence: 2,
        text: "Build: output\nstep 2",
        notification: {
          source: { kind: "monitor" },
          outcome: "updated",
          summary: "Build: output",
          detail: "step 2",
        },
      });
      yield* TestClock.adjust("1 second");
      // Stopping the whole chat invalidates the generation before the process exits.
      if (all) generation++;
      yield* Queue.offer(events, {
        ...base,
        sequence: 3,
        text: "Build: stopped",
        notification: {
          source: { kind: "monitor" },
          outcome: "cancelled",
          summary: "Build: stopped",
        },
      });
      yield* TestClock.adjust(0);
      const acked = (yield* Queue.clear(acknowledged)).flat().toSorted((a, b) => a - b);
      expect(acked).toEqual([1, 2, 3]);
      yield* TestClock.adjust("5 minutes");
      expect(dispatched).toEqual([]);
      expect(yield* Queue.clear(attempted)).toEqual([]);
      expect(yield* Queue.size(acknowledged)).toBe(0);
    }).pipe(
      Effect.provide(
        MonitorDelivery.layer.pipe(
          Layer.provide(
            Layer.mock(MonitorService.MonitorService)({
              events: Stream.fromQueue(events),
              acknowledge: (event) =>
                Queue.offer(acknowledged, event.sequences ?? [event.sequence]).pipe(Effect.asVoid),
              canDeliver: (event) => event.generation === generation,
              hasOpenWork: () => true,
              ownsCwd: () => false,
              recover: () => Effect.void,
            }),
          ),
          Layer.provide(
            Layer.mock(Orchestrator.OrchestratorV2)({
              getThreadShell: () =>
                Effect.succeed({ activeRunId: null } as unknown as OrchestrationV2ThreadShell),
              dispatch: (command) =>
                Effect.gen(function* () {
                  if (command.type !== "message.dispatch") return { sequence: 0, storedEvents: [] };
                  yield* Queue.offer(attempted, 1);
                  if (command.notification?.outcome === "updated")
                    return yield* new Orchestrator.OrchestratorProjectionError({ threadId });
                  dispatched.push(command.text);
                  return { sequence: 0, storedEvents: [] };
                }),
            }),
          ),
        ),
      ),
    );
  }).pipe(Effect.scoped),
);
