import type {
  OrchestrationV2Command,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2ThreadShellSnapshot,
  OrchestrationV2StoredEvent,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
  ProviderApprovalDecision,
  ProviderUserInputAnswers,
  CommandId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Latch from "effect/Latch";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import * as Orchestrator from "../Orchestrator.ts";
import type { RecordedCommandOutput } from "./CommandOutputRecorder.ts";
import type { ProviderReplayGate } from "@t3tools/provider-testing/replayGate";

export type OrchestratorV2ScenarioStep =
  | {
      readonly type: "dispatch";
      readonly command: OrchestrationV2Command;
      readonly await?: boolean;
      readonly key?: string;
    }
  | {
      readonly type: "advance_clock";
      readonly duration: Duration.Input;
    }
  | {
      readonly type: "await";
      readonly key: string;
    }
  | {
      readonly type: "await_all";
    }
  | {
      readonly type: "await_thread_idle";
      readonly threadId: ThreadId;
    }
  | {
      /** Waits until the thread's Waiting strip lists no background work. */
      readonly type: "await_no_background_work";
      readonly threadId: ThreadId;
    }
  | {
      readonly type: "await_subagent_turn";
      readonly threadId: ThreadId;
      readonly subagentIndex: number;
      readonly ordinal: number;
    }
  | {
      readonly type: "await_run_steerable";
      readonly threadId: ThreadId;
      readonly runId: OrchestrationV2Run["id"];
    }
  | {
      readonly type: "await_run_status";
      readonly threadId: ThreadId;
      readonly runId: OrchestrationV2Run["id"];
      readonly status: OrchestrationV2Run["status"];
    }
  | {
      /**
       * Wait for a run held open for background work to finish: each time the
       * adapter arms its finish debounce (a replay gate receipt), advance the
       * test clock by exactly that debounce, until the run reaches `status`.
       */
      readonly type: "finish_held_run";
      readonly threadId: ThreadId;
      readonly runId: OrchestrationV2Run["id"];
      readonly status: OrchestrationV2Run["status"];
    }
  | {
      readonly type: "await_run_turn_item";
      readonly threadId: ThreadId;
      readonly runId: OrchestrationV2Run["id"];
      readonly itemType: OrchestrationV2TurnItem["type"];
    }
  | {
      readonly type: "release_replay_gate_after_waiting";
      readonly label: string;
      readonly threadId: ThreadId;
      readonly runId: OrchestrationV2Run["id"];
    }
  | {
      readonly type: "release_replay_gate";
      readonly label: string;
    }
  | {
      readonly type: "capture_shell_snapshot";
      readonly key: string;
    }
  | {
      readonly type: "respond_to_next_runtime_request";
      readonly threadId: ThreadId;
      readonly commandId: CommandId;
      readonly decision?: ProviderApprovalDecision;
      readonly answers?: ProviderUserInputAnswers;
      /** Captures the shell snapshot under this key while the request is pending. */
      readonly shellSnapshotKeyWhilePending?: string;
    };

export interface OrchestratorV2Scenario {
  readonly name: string;
  readonly commands: ReadonlyArray<OrchestrationV2Command>;
  readonly steps?: ReadonlyArray<OrchestratorV2ScenarioStep>;
  readonly projectionThreadIds?: ReadonlyArray<ThreadId>;
}

export interface OrchestratorV2ScenarioResult {
  readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
  readonly domainEvents: ReadonlyArray<OrchestrationV2DomainEvent>;
  readonly projections: ReadonlyMap<ThreadId, OrchestrationV2ThreadProjection>;
  readonly shellSnapshot: OrchestrationV2ThreadShellSnapshot;
  readonly capturedShellSnapshots: ReadonlyMap<string, OrchestrationV2ThreadShellSnapshot>;
  /** Live output each command streamed (never persisted). Provider replays fill it in. */
  readonly commandOutput?: ReadonlyMap<TurnItemId, RecordedCommandOutput>;
}

export class OrchestratorV2ScenarioStepError extends Schema.TaggedError<OrchestratorV2ScenarioStepError>()(
  "OrchestratorV2ScenarioStepError",
  {
    scenario: Schema.String,
    step: Schema.String,
  },
) {
  override get message(): string {
    return `Invalid orchestrator scenario step ${this.step} in ${this.scenario}.`;
  }
}

function commandThreadIds(command: OrchestrationV2Command): ReadonlyArray<ThreadId> {
  switch (command.type) {
    case "thread.create":
    case "thread.archive":
    case "thread.unarchive":
    case "thread.delete":
    case "thread.settle":
    case "thread.auto-settle":
    case "thread.unsettle":
    case "thread.snooze":
    case "thread.unsnooze":
    case "thread.auto-settle.set":
    case "thread.pin":
    case "thread.unpin":
    case "thread.pin.reorder":
    case "thread.active.reorder":
    case "thread.tool-overrides.set":
    case "thread.visit":
    case "thread.mark-unread":
    case "thread.metadata.update":
    case "thread.pull-request.link":
    case "thread.pull-request.unlink":
    case "thread.pull-request-link.sync":
    case "thread.pull-request.watch":
    case "thread.pull-request.sync":
    case "thread.title.regeneration.complete":
    case "thread.runtime-mode.set":
    case "thread.interaction-mode.set":
    case "thread.model-selection.set":
    case "provider-session.detach":
    case "message.dispatch":
    case "notification.delivery.accept":
    case "prepared-run.release":
    case "prepared-run.progress":
    case "prepared-run.fail":
    case "prepared-run.retry":
    case "subagent.stop":
    case "run.interrupt":
    case "queued-message.promote-to-steer":
    case "queue.resume":
    case "queued-run.reorder":
    case "queued-run.cancel":
    case "queued-run.edit":
    case "runtime-request.respond":
    case "thread.user-input.dismiss":
    case "thread.user-input.keep-open":
    case "checkpoint.rollback":
    case "provider.switch":
      return [command.threadId];
    case "delegated_task.request":
    case "delegated_task.wake-policy":
    case "delegated_task.completion-delivery.acknowledge":
    case "delegated_task.completion-delivery.dispose":
    case "thread.created.record":
      return [command.parentThreadId];
    case "thread.fork":
    case "thread.merge_back":
      return [command.sourceThreadId, command.targetThreadId];
  }
}

function scenarioSteps(
  scenario: OrchestratorV2Scenario,
): ReadonlyArray<OrchestratorV2ScenarioStep> {
  return (
    scenario.steps ??
    scenario.commands.map((command) => ({
      type: "dispatch" as const,
      command,
      await: true,
    }))
  );
}

function scenarioCommands(scenario: OrchestratorV2Scenario): ReadonlyArray<OrchestrationV2Command> {
  return scenarioSteps(scenario).flatMap((step) =>
    step.type === "dispatch" ? [step.command] : [],
  );
}

const findPendingRuntimeRequest = (projection: OrchestrationV2ThreadProjection) =>
  projection.runtimeRequests.find((request) => request.status === "pending");

const hasActiveRun = (projection: OrchestrationV2ThreadProjection) =>
  projection.runs.some((run) =>
    ["preparing", "queued", "starting", "running", "waiting"].includes(run.status),
  );

const SCENARIO_WAIT_DEADLINE_MS = 60_000;

function collectProjectionThreadIds(scenario: OrchestratorV2Scenario): ReadonlyArray<ThreadId> {
  if (scenario.projectionThreadIds) {
    return scenario.projectionThreadIds;
  }

  const ids = new Set<ThreadId>();
  for (const command of scenarioCommands(scenario)) {
    for (const threadId of commandThreadIds(command)) {
      ids.add(threadId);
    }
  }
  return Array.from(ids);
}

export function runOrchestratorV2Scenario(
  scenario: OrchestratorV2Scenario,
  options: {
    readonly replayGate?: ProviderReplayGate;
    /** Runs after the steps, while the provider session is still open. */
    readonly afterSteps?: Effect.Effect<void>;
  } = {},
): Effect.Effect<
  OrchestratorV2ScenarioResult,
  Orchestrator.OrchestratorV2Error | OrchestratorV2ScenarioStepError,
  Orchestrator.OrchestratorV2
> {
  return Effect.scoped(
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const storedEventGroups: Array<ReadonlyArray<OrchestrationV2StoredEvent>> = [];
      const observedStoredEvents: Array<OrchestrationV2StoredEvent> = [];
      const changed = yield* Latch.make();
      // Scenario steps run one at a time. Reuse the recorder's subscription, including
      // its catch-up from the store if a dispatch beats the start of the subscription.
      let wakeOn: ReadonlyArray<OrchestrationV2DomainEvent["type"]> | "all" = [];
      yield* orchestrator.streamStoredEvents.pipe(
        Stream.runForEachArray((events) =>
          Effect.sync(() => {
            observedStoredEvents.push(...events);
            const types = wakeOn;
            if (types === "all" || events.some(({ event }) => types.includes(event.type))) {
              changed.openUnsafe();
            }
          }),
        ),
        Effect.forkScoped,
      );

      const waitFor = Effect.fnUntraced(function* <A>(
        eventTypes: typeof wakeOn,
        read: Effect.Effect<A, Orchestrator.OrchestratorV2Error>,
        ready: (state: A) => boolean,
        describe: (state: A) => string,
      ) {
        const deadline = performance.now() + SCENARIO_WAIT_DEADLINE_MS;
        wakeOn = eventTypes;
        while (true) {
          // Close before reading so even a commit during the read leaves a notification.
          yield* changed.close;
          const state = yield* read;
          if (ready(state)) {
            wakeOn = [];
            return state;
          }
          const remaining = deadline - performance.now();
          if (
            remaining <= 0 ||
            Option.isNone(
              yield* changed.await.pipe(
                Effect.timeoutOption(Duration.millis(remaining)),
                Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
              ),
            )
          ) {
            return yield* new OrchestratorV2ScenarioStepError({
              scenario: scenario.name,
              step: describe(state),
            });
          }
        }
      });

      const backgroundDispatches = new Map<
        string,
        Fiber.Fiber<ReadonlyArray<OrchestrationV2StoredEvent>, Orchestrator.OrchestratorV2Error>
      >();
      const capturedShellSnapshots = new Map<string, OrchestrationV2ThreadShellSnapshot>();
      let anonymousBackgroundDispatchIndex = 0;

      const awaitDispatch = (key: string) =>
        Effect.gen(function* () {
          const fiber = backgroundDispatches.get(key);
          if (!fiber) {
            return yield* new OrchestratorV2ScenarioStepError({
              scenario: scenario.name,
              step: `await:${key}`,
            });
          }
          const events = yield* Fiber.join(fiber);
          backgroundDispatches.delete(key);
          storedEventGroups.push(events);
        });

      const waitForPendingRuntimeRequest = Effect.fnUntraced(function* (threadId: ThreadId) {
        const projection = yield* waitFor(
          // The provider can publish the request before its prompt. Answer the same
          // card the fixture asserts, once both are stored.
          ["runtime-request.updated", "turn-item.updated"],
          orchestrator.getThreadProjection(threadId),
          (state) => {
            const request = findPendingRuntimeRequest(state);
            return (
              request !== undefined &&
              state.turnItems.some(
                (item) =>
                  (item.type === "approval_request" || item.type === "user_input_request") &&
                  item.requestId === request.id,
              )
            );
          },
          (state) => {
            const runState = state.runs.map((run) => `${run.id}:${run.status}`).join(",");
            return `respond_to_next_runtime_request:${threadId}:runs=${runState}:providerTurns=${state.providerTurns.length}`;
          },
        );
        return findPendingRuntimeRequest(projection)!;
      });

      const waitForThreadIdle = (threadId: ThreadId) =>
        waitFor(
          ["run.created", "run.updated"],
          orchestrator.getThreadProjection(threadId),
          (projection) => !hasActiveRun(projection),
          (projection) => {
            const activeRuns = projection.runs
              .filter((run) =>
                ["preparing", "queued", "starting", "running", "waiting"].includes(run.status),
              )
              .map((run) => `${run.id}:${run.status}`)
              .join(",");
            const pendingRequests = projection.runtimeRequests
              .filter((request) => request.status === "pending")
              .map((request) => `${request.id}:${request.kind}`)
              .join(",");
            return `await_thread_idle:${threadId}:runs=${activeRuns}:requests=${pendingRequests}`;
          },
        );

      const waitForNoBackgroundWork = (threadId: ThreadId) =>
        waitFor(
          "all",
          orchestrator.getThreadShell(threadId),
          (shell) => (shell?.pendingBackgroundTasks?.length ?? 0) === 0,
          (shell) =>
            `await_no_background_work:${threadId}:pending=${shell?.pendingBackgroundTasks?.map((task) => task.taskId).join(",")}`,
        );

      const waitForRunSteerable = (threadId: ThreadId, runId: OrchestrationV2Run["id"]) =>
        waitFor(
          ["run.created", "run.updated", "provider-turn.updated"],
          orchestrator.getThreadProjection(threadId),
          (projection) => {
            const run = projection.runs.find((candidate) => candidate.id === runId);
            return (
              run?.status === "running" &&
              run.activeAttemptId !== null &&
              projection.providerTurns.some(
                (candidate) =>
                  candidate.runAttemptId === run.activeAttemptId && candidate.status === "running",
              )
            );
          },
          () => `await_run_steerable:${runId}`,
        );

      const waitForRunStatus = (
        threadId: ThreadId,
        runId: OrchestrationV2Run["id"],
        status: OrchestrationV2Run["status"],
      ) =>
        waitFor(
          ["run.created", "run.updated"],
          orchestrator
            .getThreadProjection(threadId)
            .pipe(Effect.map((projection) => projection.runs.find((run) => run.id === runId))),
          (run) => run?.status === status,
          (run) => `await_run_status:${runId}:${status}:actual=${run?.status ?? "missing"}`,
        );

      const waitForRunTurnItem = (
        threadId: ThreadId,
        runId: OrchestrationV2Run["id"],
        itemType: OrchestrationV2TurnItem["type"],
      ) =>
        waitFor(
          ["turn-item.updated"],
          orchestrator.getThreadProjection(threadId),
          (projection) =>
            projection.turnItems.some((item) => item.runId === runId && item.type === itemType),
          () => `await_run_turn_item:${runId}:${itemType}`,
        );

      const waitForReplayGate = Effect.fnUntraced(function* (label: string) {
        const gate = options.replayGate;
        if (gate === undefined) {
          return yield* new OrchestratorV2ScenarioStepError({
            scenario: scenario.name,
            step: `release_replay_gate:${label}:not_configured`,
          });
        }
        // A gate can be reached without any new stored event.
        const reached = yield* Effect.promise(() => gate.waitForReached(label)).pipe(
          Effect.timeoutOption(Duration.millis(SCENARIO_WAIT_DEADLINE_MS)),
          Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
        );
        if (Option.isNone(reached) || !reached.value) {
          return yield* new OrchestratorV2ScenarioStepError({
            scenario: scenario.name,
            step: `release_replay_gate:${label}:not_reached`,
          });
        }
        return gate;
      });

      const releaseReplayGateAfterWaiting = Effect.fnUntraced(function* (
        label: string,
        threadId: ThreadId,
        runId: OrchestrationV2Run["id"],
      ) {
        const gate = yield* waitForReplayGate(label);
        const { providerThread } = yield* waitFor(
          ["run.updated", "provider-thread.updated"],
          orchestrator.getThreadProjection(threadId).pipe(
            Effect.map((projection) => {
              const run = projection.runs.find((candidate) => candidate.id === runId);
              const providerThread = projection.providerThreads.find(
                (candidate) => candidate.id === run?.providerThreadId,
              );
              return {
                run,
                providerThread,
                pending: providerThread?.pendingBackgroundTasks?.length ?? 0,
              };
            }),
          ),
          (state) => state.run?.status === "completed" && state.pending > 0,
          ({ run, pending }) =>
            `release_replay_gate_after_waiting:${label}:run=${run?.status ?? "missing"}:providerThread=${run?.providerThreadId ?? "missing"}:pending=${pending}`,
        );
        gate.release(label);
        const providerThreadId = providerThread!.id;
        yield* waitFor(
          ["provider-thread.updated"],
          orchestrator.getThreadProjection(threadId),
          (projection) =>
            projection.providerThreads.some(
              (candidate) =>
                candidate.id === providerThreadId &&
                candidate.status === "idle" &&
                (candidate.pendingBackgroundTasks?.length ?? 0) === 0,
            ),
          (projection) => {
            const providerState = projection.providerThreads
              .map(
                (candidate) =>
                  `${candidate.id}:${candidate.status}:pending=${candidate.pendingBackgroundTasks?.length ?? 0}`,
              )
              .join(",");
            return `await_provider_background_tasks_cleared:${threadId}:target=${providerThreadId}:providers=${providerState}`;
          },
        );
      });

      // Finish receipts earlier held runs already consumed.
      let consumedFinishReceipts = 0;
      const finishHeldRun = Effect.fn("scenario.finishHeldRun")(function* (
        step: Extract<OrchestratorV2ScenarioStep, { readonly type: "finish_held_run" }>,
      ) {
        const gate = options.replayGate;
        if (gate === undefined) {
          return yield* new OrchestratorV2ScenarioStepError({
            scenario: scenario.name,
            step: `finish_held_run:${step.runId}:no_replay_gate`,
          });
        }
        while (true) {
          // The run settles only through the latest armed debounce; a rearm
          // (a late frame) supersedes it with a new receipt. Advance past the
          // latest one, then either the run gets there or it rearmed again.
          const armed = yield* Effect.promise(() =>
            gate.waitForFinishArmed(consumedFinishReceipts),
          ).pipe(
            Effect.timeoutOption(Duration.millis(SCENARIO_WAIT_DEADLINE_MS)),
            Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
          );
          if (Option.isNone(armed)) {
            const projection = yield* orchestrator.getThreadProjection(step.threadId);
            const run = projection.runs.find((candidate) => candidate.id === step.runId);
            return yield* new OrchestratorV2ScenarioStepError({
              scenario: scenario.name,
              step: `finish_held_run:${step.runId}:${step.status}:actual=${run?.status ?? "missing"}:no_finish_armed`,
            });
          }
          consumedFinishReceipts = gate.finishArmedCount();
          yield* TestClock.adjust(armed.value);
          const settled = yield* Effect.raceFirst(
            waitForRunStatus(step.threadId, step.runId, step.status).pipe(Effect.as(true)),
            Effect.promise(() => gate.waitForFinishArmed(consumedFinishReceipts)).pipe(
              Effect.as(false),
            ),
          );
          // A finalized turn arms no further receipts, so the count is final.
          if (settled) {
            consumedFinishReceipts = gate.finishArmedCount();
            return;
          }
        }
      });

      for (const step of scenarioSteps(scenario)) {
        switch (step.type) {
          case "dispatch": {
            if (step.await ?? true) {
              const result = yield* orchestrator.dispatch(step.command);
              storedEventGroups.push(result.storedEvents);
              break;
            }

            anonymousBackgroundDispatchIndex += 1;
            const key = step.key ?? `dispatch:${anonymousBackgroundDispatchIndex}`;
            backgroundDispatches.set(
              key,
              yield* orchestrator.dispatch(step.command).pipe(
                Effect.map((result) => result.storedEvents),
                Effect.forkScoped,
              ),
            );
            break;
          }
          case "advance_clock":
            yield* TestClock.adjust(step.duration);
            break;
          case "await":
            yield* awaitDispatch(step.key);
            break;
          case "await_all":
            for (const key of Array.from(backgroundDispatches.keys())) {
              yield* awaitDispatch(key);
            }
            break;
          case "await_thread_idle":
            yield* waitForThreadIdle(step.threadId);
            break;
          case "await_no_background_work":
            yield* waitForNoBackgroundWork(step.threadId);
            break;
          case "await_subagent_turn": {
            const parent = yield* orchestrator.getThreadProjection(step.threadId);
            const child = parent.subagents[step.subagentIndex]?.childThreadId;
            if (child == null) {
              return yield* new OrchestratorV2ScenarioStepError({
                scenario: scenario.name,
                step: `await_subagent_turn:${step.threadId}:missing_child=${step.subagentIndex}`,
              });
            }
            yield* waitFor(
              ["provider-turn.updated"],
              Effect.sync(() => observedStoredEvents),
              (events) =>
                events.some(
                  ({ event }) =>
                    event.type === "provider-turn.updated" &&
                    event.threadId === child &&
                    event.payload.ordinal === step.ordinal &&
                    event.payload.status === "completed",
                ),
              () => `await_subagent_turn:${child}:${step.ordinal}`,
            );
            break;
          }
          case "await_run_steerable":
            yield* waitForRunSteerable(step.threadId, step.runId);
            break;
          case "await_run_status":
            yield* waitForRunStatus(step.threadId, step.runId, step.status);
            break;
          case "finish_held_run":
            yield* finishHeldRun(step);
            break;
          case "await_run_turn_item":
            yield* waitForRunTurnItem(step.threadId, step.runId, step.itemType);
            break;
          case "release_replay_gate_after_waiting":
            yield* releaseReplayGateAfterWaiting(step.label, step.threadId, step.runId);
            break;
          case "release_replay_gate":
            (yield* waitForReplayGate(step.label)).release(step.label);
            break;
          case "capture_shell_snapshot":
            capturedShellSnapshots.set(step.key, yield* orchestrator.getShellSnapshot());
            break;
          case "respond_to_next_runtime_request": {
            const request = yield* waitForPendingRuntimeRequest(step.threadId);
            if (step.shellSnapshotKeyWhilePending !== undefined) {
              capturedShellSnapshots.set(
                step.shellSnapshotKeyWhilePending,
                yield* orchestrator.getShellSnapshot(),
              );
            }
            const result = yield* orchestrator.dispatch({
              type: "runtime-request.respond",
              commandId: step.commandId,
              threadId: step.threadId,
              requestId: request.id,
              ...(step.decision === undefined ? {} : { decision: step.decision }),
              ...(step.answers === undefined ? {} : { answers: step.answers }),
            });
            storedEventGroups.push(result.storedEvents);
            break;
          }
        }
      }

      for (const key of Array.from(backgroundDispatches.keys())) {
        yield* awaitDispatch(key);
      }
      if (options.afterSteps !== undefined) {
        yield* options.afterSteps;
      }

      const shellSnapshot = yield* orchestrator.getShellSnapshot();
      const projectionThreadIds = new Set(collectProjectionThreadIds(scenario));
      for (const thread of shellSnapshot.threads) {
        projectionThreadIds.add(thread.id);
      }
      const projections = new Map<ThreadId, OrchestrationV2ThreadProjection>();
      for (const threadId of projectionThreadIds) {
        projections.set(threadId, yield* orchestrator.getThreadProjection(threadId));
      }

      yield* Effect.yieldNow;

      const storedEvents = (
        observedStoredEvents.length > 0 ? observedStoredEvents : storedEventGroups.flat()
      ).toSorted((left, right) => left.sequence - right.sequence);
      return {
        storedEvents,
        domainEvents: storedEvents.map((stored) => stored.event),
        projections,
        shellSnapshot,
        capturedShellSnapshots,
      };
    }),
  ).pipe(
    // A failed step can leave provider frames held at a gate. Release them
    // before the harness shuts the provider down, or teardown waits on them.
    Effect.ensuring(Effect.sync(() => options.replayGate?.releaseAll())),
  );
}
