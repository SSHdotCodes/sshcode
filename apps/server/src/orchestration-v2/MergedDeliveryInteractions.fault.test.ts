import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  type CheckpointRef,
  CheckpointScopeId,
  CommandId,
  MessageId,
  NodeId,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
  VcsProcessTimeoutError,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as MonitorDelivery from "../monitors/MonitorDelivery.ts";
import * as MonitorService from "../monitors/MonitorService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectWorker from "./EffectWorker.ts";
import { THREAD_SEND_COMPLETION_MESSAGE_ID_PREFIX } from "./NotificationMailbox.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import { sweepCrashes } from "./testkit/FaultSweep.ts";
import { faultScenarios } from "./testkit/faultScenarios.ts";
import {
  createScriptedThread,
  type LeadInput,
  makeScriptedAdapter,
} from "./testkit/LeadTrace.testkit.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

/** Deterministic PRNG so every failing seed reproduces identically. */
function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, items: ReadonlyArray<T>): T {
  return items[Math.floor(rng() * items.length)]!;
}

const makeProcess = Effect.gen(function* () {
  const stdout = yield* Queue.unbounded<readonly [string, Deferred.Deferred<void>], Cause.Done>();
  const stderr = yield* Queue.unbounded<readonly [string, Deferred.Deferred<void>], Cause.Done>();
  const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
  let released = false;
  const read = (queue: typeof stdout) =>
    Stream.fromQueue(queue).pipe(
      Stream.flatMap(([text, done]) =>
        Stream.concat(
          Stream.encodeText(Stream.make(text)),
          Stream.fromEffect(Deferred.succeed(done, undefined)).pipe(Stream.drain),
        ),
      ),
    );
  const write = (queue: typeof stdout, text: string) =>
    Effect.gen(function* () {
      const done = yield* Deferred.make<void>();
      yield* Queue.offer(queue, [text, done]);
      yield* Deferred.await(done);
    });
  const release = Effect.gen(function* () {
    released = true;
    yield* Queue.end(stdout);
    yield* Queue.end(stderr);
  });
  return {
    handle: ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(1),
      exitCode: Deferred.await(exit),
      isRunning: Effect.sync(() => !released),
      kill: () => release,
      unref: Effect.succeed(Effect.void),
      stdin: Sink.drain,
      stdout: read(stdout),
      stderr: read(stderr),
      all: Stream.empty,
      getInputFd: () => Sink.drain,
      getOutputFd: () => Stream.empty,
    }),
    release,
    stdout: (text: string) => write(stdout, text),
    finish: (code: number) =>
      Effect.gen(function* () {
        yield* Queue.end(stdout);
        yield* Queue.end(stderr);
        yield* Deferred.succeed(exit, ChildProcessSpawner.ExitCode(code));
      }),
  };
});

it.effect(
  "CheckpointService shared snapshots (300 seeds): random captures, baselines, restores, edits, failures and interrupts",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const folder = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cp-fuzz-" });

      for (let seed = 1; seed <= 300; seed++) {
        const rng = mulberry32(seed);
        let diskVersion = 0;
        let activeWriters = 0;
        let overlapDetected = false;
        const refVersions = new Map<CheckpointRef, number>();
        const failNextRefs = new Set<CheckpointRef>();
        // An interrupted writer has stopped writing, so it counts out however it ends.
        const writing = <A, E, R>(write: Effect.Effect<A, E, R>) =>
          Effect.acquireUseRelease(
            Effect.sync(() => {
              if (++activeWriters > 1) overlapDetected = true;
            }),
            () => write,
            () => Effect.sync(() => activeWriters--),
          );

        const layer = CheckpointService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              IdAllocator.layer,
              Layer.mock(CheckpointStore.CheckpointStore)({
                isGitRepository: () => Effect.succeed(true),
                hasCheckpointRef: ({ checkpointRef }) =>
                  Effect.sync(() => refVersions.has(checkpointRef)),
                missingCheckpointRefs: ({ checkpointRefs }) =>
                  Effect.sync(() => checkpointRefs.filter((ref) => !refVersions.has(ref))),
                diffCheckpoints: () => Effect.succeed(""),
                listAuthoredPaths: () => Effect.succeed(new Set<string>()),
                captureCheckpoint: ({ cwd, checkpointRef, additionalRefs = [] }) =>
                  writing(
                    Effect.gen(function* () {
                      const snap = diskVersion;
                      yield* Effect.yieldNow;
                      const all = [checkpointRef, ...additionalRefs];
                      const shouldFail = all.some((ref) => failNextRefs.delete(ref));
                      if (shouldFail) {
                        return yield* new VcsProcessTimeoutError({
                          operation: "captureCheckpoint",
                          command: "git",
                          cwd,
                          timeoutMs: 1000,
                        });
                      }
                      for (const ref of all) refVersions.set(ref, snap);
                    }),
                  ),
                restoreCheckpoint: ({ checkpointRef }) =>
                  writing(
                    Effect.gen(function* () {
                      const version = refVersions.get(checkpointRef);
                      yield* Effect.yieldNow;
                      if (version !== undefined) diskVersion = version;
                      return version !== undefined;
                    }),
                  ),
                deleteCheckpointRefs: ({ checkpointRefs }) =>
                  writing(
                    Effect.gen(function* () {
                      yield* Effect.yieldNow;
                      for (const ref of checkpointRefs) refVersions.delete(ref);
                    }),
                  ),
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const checkpoints = yield* CheckpointService.CheckpointServiceV2;
          const now = DateTime.makeUnsafe("2026-12-24T18:00:00.000Z");
          const makeScope = (name: string): OrchestrationV2CheckpointScope => ({
            id: CheckpointScopeId.make(`scope:${seed}:${name}`),
            threadId: ThreadId.make(`thread:${seed}:${name}`),
            runId: RunId.make(`run:${seed}:${name}`),
            nodeId: NodeId.make(`node:${seed}:${name}`),
            parentScopeId: null,
            providerThreadId: ProviderThreadId.make(`pt:${seed}:${name}`),
            kind: "root_run",
            ordinalWithinParent: 0,
            advancesAppRunCount: true,
            cwd: folder,
            createdAt: now,
          });

          const count = 4 + Math.floor(rng() * 6);
          const fibers: Array<Fiber.Fiber<void>> = [];
          for (let i = 0; i < count; i++) {
            const scope = makeScope(`chat-${i}`);
            const op = pick(rng, ["capture", "capture", "baseline", "restore"] as const);
            if (rng() < 0.35) diskVersion++;

            if (op === "baseline") {
              const ref = yield* CheckpointService.checkpointRefForScopeOrdinal({
                scopeId: scope.id,
                ordinalWithinScope: 0,
              });
              if (rng() < 0.15) failNextRefs.add(ref);
              fibers.push(
                yield* checkpoints.captureBaseline({ scope, ordinalWithinScope: 0 }).pipe(
                  Effect.exit,
                  Effect.map((exit) => {
                    if (Exit.isSuccess(exit)) {
                      assert.isTrue(refVersions.has(ref), `seed ${seed}: baseline ref missing`);
                    }
                  }),
                  Effect.forkChild,
                ),
              );
            } else if (op === "capture") {
              const ref = yield* CheckpointService.checkpointRefForScopeOrdinal({
                scopeId: scope.id,
                ordinalWithinScope: 1,
              });
              if (rng() < 0.15) failNextRefs.add(ref);
              fibers.push(
                yield* checkpoints
                  .capture({
                    scope,
                    runId: scope.runId!,
                    nodeId: scope.nodeId!,
                    ordinalWithinScope: 1,
                    appRunOrdinal: 1,
                    capturedAt: now,
                  })
                  .pipe(
                    Effect.exit,
                    Effect.map((exit) => {
                      if (Exit.isSuccess(exit) && exit.value.status === "ready") {
                        assert.isTrue(
                          refVersions.has(exit.value.ref),
                          `seed ${seed}: ready capture ref missing`,
                        );
                      }
                    }),
                    Effect.forkChild,
                  ),
              );
            } else {
              const existing = [...refVersions.keys()];
              if (existing.length > 0) {
                const targetRef = pick(rng, existing);
                fibers.push(
                  yield* checkpoints
                    .restore({
                      scope,
                      checkpoint: {
                        id: `cp:${seed}:${i}` as never,
                        threadId: scope.threadId,
                        scopeId: scope.id,
                        runId: scope.runId,
                        nodeId: scope.nodeId,
                        parentCheckpointId: null,
                        ordinalWithinScope: 1,
                        appRunOrdinal: 1,
                        ref: targetRef,
                        status: "ready",
                        files: [],
                        capturedAt: now,
                      },
                    })
                    .pipe(Effect.ignore, Effect.forkChild),
                );
              }
            }
            if (fibers.length > 1 && rng() < 0.15) yield* Fiber.interrupt(fibers[0]!);
            if (rng() < 0.4) yield* Effect.yieldNow;
          }
          yield* Effect.forEach(fibers, Fiber.await);
          assert.isFalse(overlapDetected, `seed ${seed}: workspace lock overlap detected`);
        }).pipe(Effect.provide(layer));
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "MonitorDelivery + MonitorService (200 seeds + silence-after-backoff): exits and stuck-job notices arrive at once",
  () =>
    Effect.gen(function* () {
      // Part A: 200 seeded rounds of random noisy output, urgent stuck notices, picked lines, busy/idle flips, and exits.
      for (let seed = 1; seed <= 200; seed++) {
        const rng = mulberry32(seed);
        const events = yield* Queue.unbounded<MonitorService.MonitorEvent>();
        const dispatched: Array<{
          readonly at: number;
          readonly outcome: string;
          readonly text: string;
        }> = [];
        let busy = false;
        let seq = 0;

        yield* Effect.gen(function* () {
          const threadId = ThreadId.make(`thread:mon-fuzz-${seed}`);
          const monitorId = `monitor:fuzz-${seed}`;
          const pickedMode = rng() < 0.35;
          const steps = 8 + Math.floor(rng() * 12);

          for (let s = 0; s < steps; s++) {
            busy = rng() < 0.25;
            const kind = pick(rng, ["noise", "noise", "noise", "urgent"] as const);
            if (kind === "urgent") {
              yield* Queue.offer(events, {
                monitorId,
                threadId,
                generation: 0,
                sequence: ++seq,
                urgent: true,
                ...(pickedMode ? { picked: true } : {}),
                text: `Monitor "Job": stuck-${s}`,
                notification: {
                  source: { kind: "monitor" },
                  outcome: "updated",
                  summary: `Job: stuck-${s}`,
                },
              });
              yield* TestClock.adjust("100 millis");
              assert.equal(
                dispatched.filter((d) => d.text.includes(`stuck-${s}`)).length,
                1,
                `seed ${seed} step ${s}: urgent stuck notice delayed`,
              );
            } else {
              yield* Queue.offer(events, {
                monitorId,
                threadId,
                generation: 0,
                sequence: ++seq,
                ...(pickedMode ? { picked: true } : {}),
                text: `Monitor "Job": output\nline-${s}`,
                notification: {
                  source: { kind: "monitor" },
                  outcome: "updated",
                  summary: "Job: output",
                  detail: `line-${s}`,
                },
              });
              const advanceSec = 10 + Math.floor(rng() * 120);
              yield* TestClock.adjust(`${advanceSec} seconds`);
            }
          }
          const exitAt = yield* Clock.currentTimeMillis;
          yield* Queue.offer(events, {
            monitorId,
            threadId,
            generation: 0,
            sequence: ++seq,
            ...(pickedMode ? { picked: true } : {}),
            text: `Monitor "Job": exited with code 0`,
            notification: {
              source: { kind: "monitor" },
              outcome: "completed",
              summary: "Job: exited with code 0",
            },
          });
          yield* TestClock.adjust("100 millis");
          const exits = dispatched.filter((d) => d.outcome === "completed");
          assert.equal(exits.length, 1, `seed ${seed}: exit missing or duplicated`);
          assert.isAtMost(exits[0]!.at - exitAt, 100, `seed ${seed}: exit delayed by backoff`);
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
                  dispatch: (cmd) =>
                    Effect.gen(function* () {
                      const at = yield* Clock.currentTimeMillis;
                      if (cmd.type === "message.dispatch") {
                        dispatched.push({
                          at,
                          outcome: cmd.notification?.outcome ?? "",
                          text: cmd.text,
                        });
                      }
                      return { sequence: 0, storedEvents: [] };
                    }),
                  streamDomainEvents: Stream.never,
                  getThreadShell: () =>
                    Effect.succeed({
                      activeRunId: busy ? RunId.make("run:busy") : null,
                    } as unknown as OrchestrationV2ThreadShell),
                }),
              ),
            ),
          ),
          Effect.scoped,
        );
      }

      // Part B: End-to-end MonitorService -> MonitorDelivery silence notice after 10-minute backoff.
      const threadId = ThreadId.make("thread:monitor-silence-backoff");
      const dispatched: Array<{ readonly text: string }> = [];
      const child = yield* makeProcess;
      const spawner = ChildProcessSpawner.make(() =>
        Effect.acquireRelease(Effect.succeed(child.handle), () => child.release),
      );
      const monitorLayer = MonitorService.layer.pipe(
        Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
      );
      const deliveryLayer = MonitorDelivery.layer.pipe(
        Layer.provide(monitorLayer),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            dispatch: (cmd) =>
              Effect.sync(() => {
                if (cmd.type === "message.dispatch") dispatched.push({ text: cmd.text });
                return { sequence: 0, storedEvents: [] };
              }),
            streamDomainEvents: Stream.never,
            getThreadShell: () =>
              Effect.succeed({ activeRunId: null } as unknown as OrchestrationV2ThreadShell),
          }),
        ),
      );
      yield* Effect.gen(function* () {
        const monitors = yield* MonitorService.MonitorService;
        yield* monitors.start({
          command: "train",
          description: "Train",
          threadId,
          cwd: process.cwd(),
          requestNamespace: "fuzz",
          silenceMs: 120_000,
        });
        for (let m = 0; m < 40; m++) {
          yield* child.stdout(`step ${m}\n`);
          yield* TestClock.adjust("1 minute");
        }
        yield* TestClock.adjust("125 seconds");
        assert.isAtLeast(
          dispatched.filter((entry) => entry.text.includes("no output for")).length,
          1,
          "stuck-job silence notice must bypass MonitorDelivery backoff",
        );
      }).pipe(Effect.provide(Layer.mergeAll(monitorLayer, deliveryLayer)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "Orchestrator queue rule (50 seeds): person-queued turns always start ahead of late automatic wakes while provider notes never block steers",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-queue-fuzz-" });
        const inputs = yield* Queue.unbounded<LeadInput>();
        const ends = yield* Queue.unbounded<void>();
        const leadThread = ThreadId.make("thread:queue-fuzz");
        const adapter = makeScriptedAdapter({
          leadThreadId: leadThread,
          onInput: (input) => void Queue.offerUnsafe(inputs, input),
          script: () => Queue.take(ends).pipe(Effect.as({ reply: "Done." })),
        });
        const baseLayer = ProviderReplayHarness.layerWithRegistry(
          { name: "queue-rule-fuzz", runtimePolicyOverride: { cwd } },
          ProviderAdapterRegistry.layerFromAdapters([adapter]),
          { runEffectWorker: false },
        );
        const fullLayer = ThreadManagementService.layer.pipe(
          Layer.provideMerge(baseLayer),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(
            CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
          ),
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const manager = yield* ThreadManagementService.ThreadManagementService;
          yield* createScriptedThread(leadThread, "Queue Fuzz", cwd);

          const waitUntil = (
            label: string,
            check: (
              proj: Effect.Success<ReturnType<typeof orchestrator.getThreadProjection>>,
            ) => boolean,
            options?: { readonly resumeQueued?: boolean },
          ) =>
            Effect.gen(function* () {
              for (let attempt = 0; attempt < 200; attempt++) {
                yield* worker.drain();
                if (options?.resumeQueued === true) {
                  yield* orchestrator.resumeQueuedRuns;
                  yield* worker.drain();
                }
                const proj = yield* orchestrator.getThreadProjection(leadThread);
                if (check(proj)) return proj;
                yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
              }
              const last = yield* orchestrator.getThreadProjection(leadThread);
              return yield* Effect.die(
                new Error(
                  `Timed out waiting for ${label}; runs=${JSON.stringify(
                    last.runs.map((r) => ({
                      id: r.id,
                      msg: r.userMessageId,
                      status: r.status,
                      activeAttemptId: r.activeAttemptId,
                    })),
                  )} turns=${JSON.stringify(
                    last.providerTurns.map((t) => ({
                      id: t.id,
                      attempt: t.runAttemptId,
                      status: t.status,
                    })),
                  )}`,
                ),
              );
            });

          for (let seed = 1; seed <= 50; seed++) {
            yield* Queue.clear(ends);
            yield* Queue.clear(inputs);
            const rng = mulberry32(seed);
            const hasPersonQueued = rng() < 0.5;
            const hasProviderNote = rng() < 0.5;
            const waitMinutes = rng() < 0.65 ? 6 : 2;

            // Start an active turn and wait until its provider turn is actually running.
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`cmd:s${seed}:start`),
              threadId: leadThread,
              messageId: MessageId.make(`msg:s${seed}:start`),
              text: `Turn ${seed}`,
              attachments: [],
              createdBy: "user",
              creationSource: "web",
              dispatchMode: { type: "start_immediately" },
            });
            yield* worker.drain();
            const startedBatch = yield* Queue.clear(inputs);
            assert.equal(
              startedBatch[0]?.kind,
              "turn",
              `seed ${seed}: expected initial turn start, got ${JSON.stringify(startedBatch)}`,
            );
            yield* waitUntil(`seed ${seed} active running`, (proj) => {
              const active = proj.runs.find((r) => r.status === "running");
              return (
                active !== undefined &&
                proj.providerTurns.some(
                  (t) => t.runAttemptId === active.activeAttemptId && t.status === "running",
                )
              );
            });

            if (hasProviderNote) {
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`cmd:s${seed}:note`),
                threadId: leadThread,
                messageId: MessageId.make(`msg:s${seed}:note`),
                text: `Provider note ${seed}`,
                notification: {
                  source: { kind: "background_task" },
                  outcome: "updated",
                  summary: "Background activity updated",
                },
                attachments: [],
                dispatchMode: { type: "queue_after_active" },
                createdBy: "agent",
                creationSource: "provider",
              });
            }
            if (hasPersonQueued) {
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`cmd:s${seed}:person`),
                threadId: leadThread,
                messageId: MessageId.make(`msg:s${seed}:person`),
                text: `Person turn ${seed}`,
                attachments: [],
                createdBy: "user",
                creationSource: "web",
                dispatchMode: { type: "queue_after_active" },
                explicitQueue: true,
              });
            }

            yield* TestClock.adjust(`${waitMinutes} minutes`);

            const autoKind = pick(rng, ["monitor", "peer", "agent_auto"] as const);
            if (autoKind === "monitor") {
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`cmd:s${seed}:auto`),
                threadId: leadThread,
                messageId: MessageId.make(`message:monitor:0:m1:${seed}`),
                text: `Monitor ${seed}`,
                notification: {
                  source: { kind: "monitor" },
                  outcome: "updated",
                  summary: `Monitor ${seed}`,
                },
                attachments: [],
                dispatchMode: { type: "queue_after_active" },
                createdBy: "agent",
                creationSource: "server",
              });
            } else if (autoKind === "peer") {
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`cmd:s${seed}:auto`),
                threadId: leadThread,
                messageId: MessageId.make(`${THREAD_SEND_COMPLETION_MESSAGE_ID_PREFIX}p${seed}`),
                text: `Peer ${seed}`,
                notification: {
                  source: { kind: "background_task" },
                  outcome: "completed",
                  summary: `Peer ${seed}`,
                },
                attachments: [],
                dispatchMode: { type: "queue_after_active" },
                createdBy: "agent",
                creationSource: "server",
              });
            } else {
              yield* manager.sendToThread({
                projectId: ProjectId.make("project:lead-trace"),
                threadId: leadThread,
                commandId: CommandId.make(`cmd:s${seed}:auto`),
                messageId: MessageId.make(`msg:s${seed}:auto`),
                text: `Agent auto ${seed}`,
                attachments: [],
                mode: "auto",
                createdBy: "agent",
                creationSource: "mcp",
                senderThreadId: ThreadId.make("thread:sender"),
              });
            }
            const shouldBlockSteer = hasPersonQueued && waitMinutes >= 5;
            if (shouldBlockSteer) {
              const autoMsgId =
                autoKind === "monitor"
                  ? MessageId.make(`message:monitor:0:m1:${seed}`)
                  : autoKind === "peer"
                    ? MessageId.make(`${THREAD_SEND_COMPLETION_MESSAGE_ID_PREFIX}p${seed}`)
                    : MessageId.make(`msg:s${seed}:auto`);
              const proj = yield* waitUntil(`seed ${seed} auto queued`, (p) =>
                p.runs.some((r) => r.userMessageId === autoMsgId && r.status === "queued"),
              );
              const queuedAuto = proj.runs.find((r) => r.userMessageId === autoMsgId)!;
              assert.isUndefined(
                queuedAuto.steerWhenLiveRunId,
                `seed ${seed} (${autoKind}): automatic message tried to steer past a person's queued turn`,
              );
              const steered = (yield* Queue.clear(inputs)).filter(
                (entry) => entry.kind === "steer",
              );
              assert.isEmpty(
                steered,
                `seed ${seed} (${autoKind}): automatic message steered past a person's queued turn after ${waitMinutes}m`,
              );
            } else {
              let entry: LeadInput | undefined;
              for (let attempt = 0; attempt < 200; attempt++) {
                yield* worker.drain();
                const batch = yield* Queue.clear(inputs);
                if (batch.length > 0) {
                  entry = batch[0];
                  break;
                }
                yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
              }
              const diagProj = yield* orchestrator.getThreadProjection(leadThread);
              assert.isDefined(
                entry,
                `seed ${seed} (${autoKind}, person=${hasPersonQueued}, note=${hasProviderNote}, wait=${waitMinutes}m): no steer arrived! runs=${JSON.stringify(
                  diagProj.runs.map((r) => ({
                    id: r.id,
                    msg: r.userMessageId,
                    status: r.status,
                    steer: r.steerWhenLiveRunId,
                  })),
                )}`,
              );
              assert.equal(
                entry!.kind,
                "steer",
                `seed ${seed} (${autoKind}, person=${hasPersonQueued}, note=${hasProviderNote}, wait=${waitMinutes}m): expected steer`,
              );
            }

            // Drain every remaining active/queued turn cleanly before the next seed.
            const turnTexts: Array<string> = [];
            for (let turn = 0; turn < 15; turn++) {
              const proj = yield* orchestrator.getThreadProjection(leadThread);
              const open = proj.runs.filter((r) =>
                ["preparing", "starting", "running", "waiting", "queued"].includes(r.status),
              );
              if (open.length === 0) break;
              const running = open.find((r) => r.status === "running");
              if (running !== undefined) {
                yield* Queue.offer(ends, undefined);
              }
              yield* waitUntil(
                `seed ${seed} drain step ${turn}`,
                (next) => {
                  const nextOpen = next.runs.filter((r) =>
                    ["preparing", "starting", "running", "waiting", "queued"].includes(r.status),
                  );
                  if (nextOpen.length === 0) return true;
                  if (running !== undefined) {
                    const stillSame = nextOpen.some(
                      (r) => r.id === running.id && r.status === "running",
                    );
                    if (stillSame) return false;
                  }
                  return nextOpen.some((r) => r.status === "running");
                },
                { resumeQueued: true },
              );
              for (const entry of yield* Queue.clear(inputs)) {
                if (entry.kind === "turn") turnTexts.push(entry.text);
              }
            }
            const afterDrain = yield* orchestrator.getThreadProjection(leadThread);
            assert.isEmpty(
              afterDrain.runs.filter((r) =>
                ["preparing", "starting", "running", "waiting", "queued"].includes(r.status),
              ),
              `seed ${seed}: leftover open runs after drain`,
            );
            if (shouldBlockSteer) {
              assert.isTrue(
                turnTexts.some((text) => text.includes(`Person turn ${seed}`)),
                `seed ${seed}: person's queued turn never started! turns=${JSON.stringify(turnTexts)}`,
              );
            }
          }
        }).pipe(Effect.provide(fullLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);

it.effect("FaultHarness crash sweep on sibling-during-wake loses and repeats nothing", () =>
  Effect.gen(function* () {
    const scen = faultScenarios.find((scenario) => scenario.name === "sibling-during-wake")!;
    const { found } = yield* sweepCrashes(scen, {
      pick: (point) => point.index % 5 === 0,
    });
    assert.deepEqual(found, []);
  }),
);
