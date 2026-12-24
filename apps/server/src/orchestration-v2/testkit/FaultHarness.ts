// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - Crash copies are plain files, and some waits must be real time under a test clock.
/**
 * Drives the real orchestration runtime with a scripted model, so a test can kill the
 * server at any database commit, start it again on exactly what was on disk, and check
 * that every piece of work continued once.
 *
 * The model outlives the server the way a provider's own transcript does: `FakeWorld`
 * records every prompt it read and how far each job got. A crash keeps the world as it
 * was at that commit and starts a new "boot" on a copy of the database.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2Command,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  type RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as CheckpointStore from "../../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../../config.ts";
import * as McpSessionRegistryTestkit from "../../mcp/McpSessionRegistry.testkit.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { isProviderStorageFailure } from "../../persistence/retrySqliteFull.ts";
import * as ProjectEnrichmentService from "../../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as SourceControlProviderRegistry from "../../sourceControl/SourceControlProviderRegistry.ts";
import * as WorkspacePaths from "../../workspace/WorkspacePaths.ts";
import { ClaudeProviderCapabilitiesV2 } from "../Adapters/ClaudeAdapterV2.ts";
import * as DelegatedTaskReconcileWorker from "../DelegatedTaskReconcileWorker.ts";
import * as EffectOutbox from "../EffectOutbox.ts";
import * as EffectWorker from "../EffectWorker.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as ProviderContinuationService from "../ProviderContinuationService.ts";
import * as ProviderRetryWorker from "../ProviderRetryWorker.ts";
import * as ProviderRuntimeRecoveryService from "../ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "../ProviderSessionManager.ts";
import * as ProviderTurnStartServiceTestkit from "../ProviderTurnStartService.testkit.ts";
import { QUIET_ACCOUNT_MOVE_PROMPT, RESTART_CONTINUE_PROMPT } from "../RestartBackgroundNote.ts";
import * as EventSink from "../EventSink.ts";
import * as RuntimeLayer from "../runtimeLayer.ts";
import * as ThreadManagementService from "../ThreadManagementService.ts";
import { type SqliteTap, tapSqlite } from "./SqliteFaultTap.ts";

const driver = ProviderDriverKind.make("claudeAgent");
export const accountA: ModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "fake-model",
};
export const accountB: ModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent_2"),
  model: "fake-model",
};
export const faultProjectId = ProjectId.make("project:faults");

/** One thing the scripted model does. A job runs its steps in order, once. */
export type Step =
  | { readonly say: string }
  /** A command that runs and finishes. */
  | { readonly tool: string }
  /** A command that starts and is never heard of again. */
  | { readonly begin: string }
  /** Waits until the test opens this gate, or forever when it never does. */
  | { readonly gate: string }
  /** `delegate_task`: the child is asked to do the named job. */
  | { readonly delegate: string; readonly wake?: "always" | "settled_only" }
  /** Blocks in `delegate_task`'s wait mode until the task ends, then reads its result. */
  | { readonly wait: string }
  /** A question or approval that blocks the native turn. */
  | { readonly approval: string }
  /** `ask_user`: a card the user answers with a message, possibly after the turn. */
  | { readonly card: string }
  /** How the turn's process ends instead of completing. */
  | { readonly fail: "error" | "busy" | "stream-ends" | "stream-fails" };

export interface Prompt {
  readonly boot: number;
  readonly kind: "turn" | "steer";
  readonly threadId: ThreadId;
  readonly nativeThreadId: string;
  readonly runId: RunId;
  readonly text: string;
  /** Whether the model did anything after reading it. A prompt cut before that may be sent again. */
  acted: boolean;
}

interface NativeThread {
  /** Jobs this conversation was asked to do, and the next step of each. */
  readonly jobs: Map<string, number>;
  /** The last thing it said, which it says again when asked to continue finished work. */
  said: string;
}

/** What the model knows. Plain data, so a crash can keep an exact copy of it. */
export interface FakeWorldState {
  readonly prompts: Array<Prompt>;
  readonly finished: Array<{ readonly threadId: ThreadId; readonly job: string }>;
  readonly native: Map<string, NativeThread>;
  /** Results the model read from a blocking wait. */
  readonly waited: Array<{ readonly threadId: ThreadId; readonly text: string }>;
  /** Commands a client has sent, in order. It sends them again until it hears back. */
  readonly sent: Array<OrchestrationV2Command | OrchestrationV2ServerCommand>;
}

const emptyState = (): FakeWorldState => ({
  prompts: [],
  finished: [],
  native: new Map(),
  waited: [],
  sent: [],
});

const cloneState = (state: FakeWorldState): FakeWorldState => ({
  prompts: state.prompts.map((prompt) => ({ ...prompt })),
  finished: [...state.finished],
  native: new Map(
    [...state.native].map(
      ([id, native]) => [id, { ...native, jobs: new Map(native.jobs) }] as const,
    ),
  ),
  waited: [...state.waited],
  sent: [...state.sent],
});

export type Jobs = Readonly<Record<string, ReadonlyArray<Step>>>;

/** `[[name]]` in a message asks the model to do that job. */
export const ask = (...jobs: ReadonlyArray<string>) => jobs.map((job) => `[[${job}]]`).join(" ");
const jobsIn = (text: string) => [...text.matchAll(/\[\[([^\]]+)\]\]/g)].map((match) => match[1]!);
export const resultOf = (job: string) => `RESULT<${job}>`;

class FakeWorld {
  state: FakeWorldState;
  readonly boot: number;
  readonly jobs: Jobs;
  readonly openGates: Set<string>;
  private readonly gates = new Map<string, Deferred.Deferred<void>>();
  orchestrator: Orchestrator.OrchestratorV2["Service"] | undefined;
  /** Runs whose native turn has not ended. */
  readonly working = new Set<RunId>();
  /**
   * What the model does with a Stop: ends its turn at once, ends it later, works on to its
   * end, or hangs until the adapter gives up on it and ends the turn.
   */
  stopping: "at once" | "slowly" | "never" | "hanging" = "at once";
  /** Mistakes in the script itself, which would otherwise look like a hung model. */
  readonly broken: Array<string> = [];

  constructor(input: {
    readonly state: FakeWorldState;
    readonly boot: number;
    readonly jobs: Jobs;
    readonly openGates: ReadonlySet<string>;
  }) {
    this.state = input.state;
    this.boot = input.boot;
    this.jobs = input.jobs;
    this.openGates = new Set(input.openGates);
  }

  gate(name: string) {
    let gate = this.gates.get(name);
    if (gate === undefined) {
      gate = Deferred.makeUnsafe<void>();
      this.gates.set(name, gate);
    }
    return gate;
  }

  /** Whether the chat shows this run as cut; with `now`, for longer than a stop takes to land. */
  hasEnded(threadId: ThreadId, runId: RunId, now?: DateTime.Utc) {
    return (
      this.orchestrator?.getThreadRecords(threadId, ["runs"], { runIds: [runId] }).pipe(
        Effect.orDie,
        Effect.map(({ runs }) =>
          runs.some(
            (run) =>
              ["interrupted", "cancelled", "failed"].includes(run.status) &&
              (now === undefined ||
                (run.completedAt !== null &&
                  DateTime.toEpochMillis(now) - DateTime.toEpochMillis(run.completedAt) > 1_000)),
          ),
        ),
      ) ?? Effect.succeed(false)
    );
  }

  native(id: string) {
    let native = this.state.native.get(id);
    if (native === undefined) {
      native = { jobs: new Map(), said: "" };
      this.state.native.set(id, native);
    }
    return native;
  }
}

const OPEN = new Set(["pending", "running", "waiting"]);
const CONTINUE_PROMPTS = [
  RESTART_CONTINUE_PROMPT,
  QUIET_ACCOUNT_MOVE_PROMPT,
  ProviderRetryWorker.RETRY_PROMPT,
];

const breathe = Effect.yieldNow.pipe(
  Effect.andThen(Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)))),
);

/**
 * Whether a disk call is still out, such as the lookup of a turn's real folder. What it
 * holds up has committed nothing yet, but it is not waiting for time either.
 */
const diskIsBusy = () =>
  process.getActiveResourcesInfo().some((resource) => resource.startsWith("FSReq"));

/** The scripted model behind one provider account. Its process dies with the server. */
function makeFakeAdapter(
  world: FakeWorld,
  selection: ModelSelection,
): ProviderAdapter.ProviderAdapterV2["Service"] {
  return {
    instanceId: selection.instanceId,
    driver,
    getCapabilities: () => Effect.succeed(ClaudeProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (opened) =>
      Effect.gen(function* () {
        const scope = yield* Effect.scope;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        const ended = yield* Deferred.make<void, ProviderAdapter.ProviderAdapterV2Error>();
        const openedAt = yield* DateTime.now;
        const providerSession: OrchestrationV2ProviderSession = {
          id: opened.providerSessionId,
          driver,
          providerInstanceId: selection.instanceId,
          status: "ready",
          cwd: opened.runtimePolicy.cwd ?? process.cwd(),
          model: selection.model,
          capabilities: ClaudeProviderCapabilitiesV2,
          createdAt: openedAt,
          updatedAt: openedAt,
          lastError: null,
        };
        interface ActiveTurn {
          readonly input: ProviderAdapter.ProviderAdapterV2TurnInput;
          turn: OrchestrationV2ProviderTurn;
          readonly prompts: Array<Prompt>;
          fiber: Fiber.Fiber<void> | undefined;
          ended: boolean;
          ordinal: number;
          /** Its command that is still running. */
          open: OrchestrationV2TurnItem | undefined;
        }
        const active = new Map<ProviderTurnId, ActiveTurn>();
        const answers = new Map<RuntimeRequestId, Deferred.Deferred<void>>();
        const publish = (event: ProviderAdapter.ProviderAdapterV2Event) =>
          Queue.offer(events, event).pipe(Effect.andThen(breathe));

        const endTurn = Effect.fnUntraced(function* (
          current: ActiveTurn,
          status: "completed" | "interrupted" | "failed",
          reason: "error" | "busy" = "error",
        ) {
          if (current.ended) return;
          current.ended = true;
          active.delete(current.turn.id);
          world.working.delete(current.input.runId);
          const now = yield* DateTime.now;
          if (current.open !== undefined)
            yield* publish({
              type: "turn_item.updated",
              driver,
              turnItem: { ...current.open, status: "interrupted", completedAt: now },
            });
          current.turn = { ...current.turn, status, completedAt: now };
          yield* publish({
            type: "provider_turn.updated",
            driver,
            providerTurn: current.turn,
          });
          const base = {
            type: "turn.terminal" as const,
            driver,
            providerTurnId: current.turn.id,
            providerThreadId: current.turn.providerThreadId,
            runOrdinal: current.input.runOrdinal,
            threadDisposition: "reusable" as const,
          };
          yield* publish(
            status === "failed"
              ? {
                  ...base,
                  status,
                  failureItemOrdinal: current.ordinal + 1,
                  failure: makeProviderFailure({
                    class: "provider_error",
                    message: "The fake model failed.",
                    // The server retries a busy model by itself.
                    ...(reason === "busy" ? { retryable: true } : {}),
                  }),
                }
              : { ...base, status, failure: null },
          );
        });

        /**
         * A tool call that fails reaches the model as an error, and it tries again. A turn
         * being stopped is refused its tools, and ends in the middle of the call.
         */
        const callTool = <A, E>(
          { threadId, runId }: ProviderAdapter.ProviderAdapterV2TurnInput,
          call: Effect.Effect<A, E>,
        ): Effect.Effect<A> =>
          Effect.gen(function* () {
            for (let tries = 0; ; tries += 1) {
              const exit = yield* Effect.exit(call);
              if (Exit.isSuccess(exit)) return exit.value;
              yield* Effect.sleep("3 seconds");
              if (yield* world.hasEnded(threadId, runId)) {
                // Refused for good: a model that missed the Stop has nothing left to do either.
                world.working.delete(runId);
                return yield* Effect.never;
              }
              if (tries >= 60) return yield* Effect.die(Cause.squash(exit.cause));
            }
          });

        const runStep = Effect.fnUntraced(function* (current: ActiveTurn, job: string, step: Step) {
          const { input } = current;
          const now = yield* DateTime.now;
          if (
            world.stopping === "at once" &&
            (yield* world.hasEnded(input.threadId, input.runId, now))
          )
            world.broken.push(`the model still worked on ${input.runId} after it was stopped`);
          for (const prompt of current.prompts) prompt.acted = true;
          current.ordinal += 1;
          const ordinal = current.ordinal;
          const item = {
            id: TurnItemId.make(`item:${current.turn.id}:${ordinal}`),
            threadId: input.threadId,
            runId: input.runId,
            nodeId: input.rootNodeId,
            providerThreadId: input.providerThread.id,
            providerTurnId: current.turn.id,
            nativeItemRef: null,
            parentItemId: null,
            ordinal,
            title: null,
            startedAt: now,
            updatedAt: now,
          };
          if ("say" in step) {
            const messageId = MessageId.make(`message:${current.turn.id}:${ordinal}`);
            world.native(input.providerThread.nativeThreadRef!.nativeId!).said = step.say;
            for (const streaming of [true, false]) {
              yield* publish({
                type: "turn_item.updated",
                driver,
                turnItem: {
                  ...item,
                  type: "assistant_message",
                  messageId,
                  text: streaming ? step.say.slice(0, 1) : step.say,
                  streaming,
                  status: streaming ? "running" : "completed",
                  completedAt: streaming ? null : now,
                },
              });
            }
          } else if ("tool" in step || "begin" in step) {
            for (const status of "tool" in step
              ? (["running", "completed"] as const)
              : (["running"] as const)) {
              const turnItem: OrchestrationV2TurnItem = {
                ...item,
                type: "command_execution",
                input: "tool" in step ? step.tool : step.begin,
                status,
                ...(status === "completed" ? { output: "ok", exitCode: 0 } : {}),
                completedAt: status === "completed" ? now : null,
              };
              current.open = status === "running" ? turnItem : undefined;
              yield* publish({ type: "turn_item.updated", driver, turnItem });
            }
          } else if ("gate" in step) {
            if (!world.openGates.has(step.gate)) yield* Deferred.await(world.gate(step.gate));
          } else if ("delegate" in step) {
            const orchestrator = world.orchestrator;
            if (orchestrator === undefined) return yield* Effect.die("no orchestrator yet");
            // The model called the tool in this turn. A resumed model calls it again only if
            // the first call never answered, which reuses the same tool call id.
            yield* orchestrator
              .dispatch({
                type: "delegated_task.request",
                createdBy: "agent",
                creationSource: "mcp",
                commandId: CommandId.make(`delegate:${job}:${step.delegate}`),
                parentThreadId: input.threadId,
                parentRunId: input.runId,
                parentNodeId: input.rootNodeId,
                task: ask(step.delegate),
                title: step.delegate,
                modelSelection: input.modelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                completionWake: step.wake ?? "always",
              })
              .pipe((call) => callTool(input, call));
          } else if ("wait" in step) {
            const orchestrator = world.orchestrator;
            if (orchestrator === undefined) return yield* Effect.die("no orchestrator yet");
            while (true) {
              // A resumed model that was told the result meanwhile does not wait for it again.
              if (
                promptsWith(world.state, resultOf(step.wait)).some(
                  (p) => p.threadId === input.threadId,
                )
              )
                break;
              const { subagents } = yield* orchestrator
                .getThreadRecords(input.threadId, ["subagents"])
                .pipe(Effect.orDie);
              const task = subagents.find((candidate) => candidate.title === step.wait);
              if (task !== undefined && !OPEN.has(task.status)) {
                if (!["acknowledged", "disposed"].includes(task.completionDelivery?.state ?? ""))
                  yield* orchestrator
                    .dispatch({
                      type: "delegated_task.completion-delivery.acknowledge",
                      commandId: CommandId.make(`acknowledge:${current.turn.id}:${task.id}`),
                      parentThreadId: input.threadId,
                      taskId: task.id,
                      observedByRunId: input.runId,
                    })
                    .pipe((call) => callTool(input, call));
                world.state.waited.push({ threadId: input.threadId, text: task.result ?? "" });
                break;
              }
              // The server says so when it knows no such task, as after a power cut.
              if (task === undefined) break;
              yield* Effect.sleep("1 second");
            }
          } else if ("approval" in step) {
            const requestId = RuntimeRequestId.make(`request:${current.turn.id}:${step.approval}`);
            const nodeId = NodeId.make(`node:${requestId}`);
            const answered = yield* Deferred.make<void>();
            answers.set(requestId, answered);
            const node = {
              id: nodeId,
              threadId: input.threadId,
              runId: input.runId,
              parentNodeId: input.rootNodeId,
              rootNodeId: input.rootNodeId,
              kind: "approval_request" as const,
              countsForRun: false,
              providerThreadId: input.providerThread.id,
              providerTurnId: current.turn.id,
              nativeItemRef: null,
              runtimeRequestId: requestId,
              checkpointScopeId: null,
              startedAt: now,
            };
            const request = {
              id: requestId,
              nodeId,
              providerTurnId: current.turn.id,
              nativeRequestRef: null,
              kind: "command" as const,
              responseCapability: {
                type: "live" as const,
                providerSessionId: opened.providerSessionId,
              },
              createdAt: now,
            };
            yield* publish({
              type: "node.updated",
              driver,
              node: { ...node, status: "waiting", completedAt: null },
            });
            yield* publish({
              type: "runtime_request.updated",
              driver,
              threadId: input.threadId,
              runtimeRequest: { ...request, status: "pending", resolvedAt: null },
            });
            const close = Effect.fnUntraced(function* (status: "resolved" | "cancelled") {
              const resolvedAt = yield* DateTime.now;
              yield* publish({
                type: "runtime_request.updated",
                driver,
                threadId: input.threadId,
                runtimeRequest: { ...request, status, resolvedAt },
              });
              yield* publish({
                type: "node.updated",
                driver,
                node: {
                  ...node,
                  status: status === "resolved" ? "completed" : status,
                  completedAt: resolvedAt,
                },
              });
            });
            // Like the real programs, a stopped turn takes its question back.
            yield* Deferred.await(answered).pipe(Effect.onInterrupt(() => close("cancelled")));
            yield* close("resolved");
          } else if ("card" in step) {
            const orchestrator = world.orchestrator;
            if (orchestrator === undefined) return yield* Effect.die("no orchestrator yet");
            yield* orchestrator
              .dispatch({
                type: "user_question.ask",
                commandId: CommandId.make(`card:${job}:${step.card}`),
                threadId: input.threadId,
                runId: input.runId,
                nodeId: input.rootNodeId,
                requestId: RuntimeRequestId.make(`card:${step.card}`),
                turnItemId: TurnItemId.make(`card:${step.card}`),
                questions: [
                  {
                    id: "q",
                    header: "Pick",
                    question: `Which one for ${step.card}?`,
                    options: [
                      { label: "Red", description: "Warm" },
                      { label: "Blue", description: "Cold" },
                    ],
                  },
                ],
              })
              .pipe((call) => callTool(input, call));
          } else if (step.fail === "error" || step.fail === "busy") {
            yield* endTurn(current, "failed", step.fail);
            return yield* Effect.never;
          } else {
            current.ended = true;
            active.delete(current.turn.id);
            world.working.delete(current.input.runId);
            yield* step.fail === "stream-ends"
              ? Deferred.succeed(ended, undefined)
              : Deferred.fail(
                  ended,
                  new ProviderAdapter.ProviderAdapterEventStreamError({
                    driver,
                    providerSessionId: opened.providerSessionId,
                    cause: "The fake model process crashed.",
                  }),
                );
            return yield* Effect.never;
          }
        });

        const work = Effect.fnUntraced(function* (current: ActiveTurn) {
          const native = world.native(current.input.providerThread.nativeThreadRef!.nativeId!);
          let worked = false;
          while (true) {
            const job = [...native.jobs].find(
              ([name, next]) => next < (world.jobs[name]?.length ?? 0) + 1,
            )?.[0];
            if (job === undefined) {
              // Asked to go on with nothing left to do, a model still answers.
              if (worked && !current.prompts.some((prompt) => !prompt.acted)) break;
              yield* runStep(current, "", { say: (!worked && native.said) || "Noted." });
              worked = true;
              continue;
            }
            worked = true;
            const steps = world.jobs[job] ?? [];
            const next = native.jobs.get(job)!;
            if (next === steps.length) {
              native.jobs.set(job, next + 1);
              world.state.finished.push({ threadId: current.input.threadId, job });
              continue;
            }
            // A step the server cut is taken again; a finished one or a failure never is.
            if ("fail" in steps[next]!) native.jobs.set(job, next + 1);
            yield* runStep(current, job, steps[next]!);
            native.jobs.set(job, next + 1);
          }
          yield* endTurn(current, "completed");
        });

        const dropUnfinished = (jobs: Map<string, number>, asked: ReadonlyArray<string> = []) => {
          for (const [job, next] of jobs)
            if (next <= (world.jobs[job]?.length ?? 0) && !asked.includes(job))
              jobs.set(job, Infinity);
        };
        const read = (kind: Prompt["kind"], current: ActiveTurn, text: string) => {
          const nativeThreadId = current.input.providerThread.nativeThreadRef!.nativeId!;
          const prompt: Prompt = {
            boot: world.boot,
            kind,
            threadId: current.input.threadId,
            nativeThreadId,
            runId: current.input.runId,
            text,
            acted: false,
          };
          world.state.prompts.push(prompt);
          current.prompts.push(prompt);
          const native = world.native(nativeThreadId);
          // A model answers what it is asked now. It takes up a turn that was cut only when told.
          if (kind === "turn" && !CONTINUE_PROMPTS.some((prompt) => text.includes(prompt)))
            dropUnfinished(native.jobs, jobsIn(text));
          // Asked anew for a job it had dropped, it does that job after all.
          for (const job of jobsIn(text))
            if ((native.jobs.get(job) ?? Infinity) === Infinity) native.jobs.set(job, 0);
        };

        const threadFor = (
          threadId: ThreadId,
          nativeId: string,
          now: DateTime.Utc,
        ): OrchestrationV2ProviderThread => ({
          id: ProviderThreadId.make(`provider-thread:${nativeId}`),
          driver,
          providerInstanceId: selection.instanceId,
          providerSessionId: opened.providerSessionId,
          appThreadId: threadId,
          ownerNodeId: null,
          nativeThreadRef: { driver, nativeId, strength: "strong" },
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          contextUsage: null,
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        });

        const unused = (detail: string) =>
          Effect.fail(new ProviderAdapter.ProviderAdapterProtocolError({ driver, detail }));
        const runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
          instanceId: selection.instanceId,
          driver,
          providerSessionId: opened.providerSessionId,
          providerSession,
          backgroundTasksEndWithProcess: true,
          events: Stream.fromQueue(events).pipe(Stream.interruptWhen(Deferred.await(ended))),
          ensureThread: (input) =>
            Effect.map(DateTime.now, (now) =>
              threadFor(input.threadId, `native:${selection.instanceId}:${input.threadId}`, now),
            ),
          resumeThread: ({ providerThread }) =>
            Effect.succeed({ ...providerThread, providerSessionId: opened.providerSessionId }),
          startTurn: (input) =>
            Effect.gen(function* () {
              const now = yield* DateTime.now;
              const id = ProviderTurnId.make(`turn:${input.attemptId}`);
              const current: ActiveTurn = {
                input,
                turn: {
                  id,
                  providerThreadId: input.providerThread.id,
                  nodeId: input.rootNodeId,
                  runAttemptId: input.attemptId,
                  nativeTurnRef: null,
                  ordinal: input.providerTurnOrdinal,
                  status: "running",
                  startedAt: now,
                  completedAt: null,
                },
                prompts: [],
                fiber: undefined,
                ended: false,
                open: undefined,
                ordinal: input.providerTurnOrdinal * 100 + 1,
              };
              // The model works by itself from the moment it reads the prompt: it does not
              // stop because the server stopped waiting for the start to be confirmed.
              yield* Effect.uninterruptible(
                Effect.gen(function* () {
                  active.set(id, current);
                  world.working.add(input.runId);
                  read("turn", current, input.message.text);
                  current.fiber = yield* Effect.forkIn(
                    Effect.interruptible(
                      publish({
                        type: "provider_turn.updated",
                        driver,
                        providerTurn: current.turn,
                      }).pipe(
                        Effect.andThen(work(current)),
                        Effect.tapDefect((defect) =>
                          Effect.sync(() =>
                            world.broken.push(`the fake model broke: ${String(defect)}`),
                          ),
                        ),
                      ),
                    ),
                    scope,
                  );
                }),
              );
              yield* breathe;
            }),
          steerTurn: (input) =>
            Effect.gen(function* () {
              const current = active.get(input.providerTurnId);
              if (current === undefined)
                return yield* new ProviderAdapter.ProviderAdapterSteerRunUnsupportedError({
                  driver,
                  providerThreadId: input.providerThread.id,
                });
              read("steer", current, input.message.text);
              yield* publish({
                type: "steer.updated",
                driver,
                threadId: input.threadId,
                runId: input.runId,
                messageId: input.message.messageId,
                status: "completed",
              });
            }),
          interruptTurn: (input) =>
            Effect.gen(function* () {
              const current = active.get(input.providerTurnId);
              if (current === undefined) return;
              if (world.stopping === "hanging") yield* Effect.sleep("25 seconds");
              if (world.stopping === "never") return;
              if (world.stopping === "slowly") {
                yield* Effect.sleep("20 seconds").pipe(
                  Effect.andThen(endTurn(current, "interrupted")),
                  Effect.forkIn(scope),
                );
                return;
              }
              if (current.fiber !== undefined) yield* Fiber.interrupt(current.fiber);
              const native = world.native(input.providerThread.nativeThreadRef!.nativeId!);
              dropUnfinished(native.jobs);
              yield* endTurn(current, "interrupted");
            }),
          respondToRuntimeRequest: (input) =>
            Effect.gen(function* () {
              const answered = answers.get(input.requestId);
              if (answered === undefined)
                return yield* new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                  driver,
                  requestId: input.requestId,
                  cause: "Nothing is waiting on this request.",
                });
              yield* Deferred.succeed(answered, undefined);
            }),
          readThreadSnapshot: () => unused("readThreadSnapshot"),
          rollbackThread: (input) =>
            Effect.succeed({
              providerThread: input.providerThread,
              messages: [],
              runtimeRequests: [],
            }),
          forkThread: (input) =>
            Effect.map(DateTime.now, (now) => {
              const nativeId = `native:${selection.instanceId}:${input.targetThreadId}`;
              const source = world.native(input.sourceProviderThread.nativeThreadRef!.nativeId!);
              // A copy of the conversation: what it was still doing stays with the original.
              world.state.native.set(nativeId, {
                said: source.said,
                jobs: new Map([...source.jobs].map(([job]) => [job, Infinity])),
              });
              return threadFor(input.targetThreadId, nativeId, now);
            }),
        };
        return runtime;
      }),
  };
}

const layerServer = (
  world: FakeWorld,
  settings: Parameters<typeof ServerSettings.layerTest>[0],
) => {
  const instances = [accountA, accountB].map((selection): ProviderInstance => ({
    instanceId: selection.instanceId,
    driverKind: driver,
    continuationIdentity: { driverKind: driver, continuationKey: "fake:shared" },
    displayName: selection.instanceId,
    enabled: true,
    snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
    orchestrationAdapter: makeFakeAdapter(world, selection),
    textGeneration: {} as ProviderInstance["textGeneration"],
  }));
  const noIdentity = {
    repositoryIdentity: null,
    faviconPath: null,
    repositoryIdentityResolved: false,
  };
  const layerPlatform = Layer.merge(
    NodeServices.layer,
    Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
      resolveLink: () => Effect.die("unused title link"),
    }),
  );
  const layerWorkers = Layer.mergeAll(
    ProviderContinuationService.layer,
    DelegatedTaskReconcileWorker.layer,
    ProviderRetryWorker.layer,
  ).pipe(
    Layer.provide(
      Layer.mergeAll(Scheduler.layer, ProviderContinuationRequests.layer, IdAllocator.layer),
    ),
  );
  return layerWorkers.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        RuntimeLayer.layer,
        RuntimeLayer.layerEventSink,
        ProjectionStore.layer,
        EffectOutbox.layer,
      ),
    ),
    Layer.provideMerge(RuntimeLayer.layerProjectService),
    Layer.provide(
      Layer.mock(WorkspacePaths.WorkspacePaths)({
        normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
      }),
    ),
    Layer.provide(ProviderTurnStartServiceTestkit.layer),
    Layer.provide(
      Layer.succeed(ProjectEnrichmentService.ProjectEnrichmentService, {
        peek: () => Effect.succeed(noIdentity),
        request: () => Effect.void,
        getAvailable: () => Effect.succeed(noIdentity),
        invalidate: () => Effect.void,
        subscribeChanges: Effect.never,
      }),
    ),
    Layer.provide(McpSessionRegistryTestkit.layer),
    Layer.provide(McpProviderSessions.layer),
    Layer.provide(
      Layer.mock(CheckpointStore.CheckpointStore)({
        isGitRepository: () => Effect.succeed(false),
      }),
    ),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-fault-harness-" })),
    Layer.provide(
      Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
        getInstance: (id) => Effect.succeed(instances.find((entry) => entry.instanceId === id)),
        listInstances: Effect.succeed(instances),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.never,
      }),
    ),
    Layer.provide(layerPlatform),
    Layer.provideMerge(ServerSettings.layerTest(settings)),
    // A crash point is a commit's number, so every run needs the same commits. Last, because the
    // event store is built once for all the layers above.
    Layer.provide(Layer.succeed(EventSink.GroupCommitSpacing, 0)),
  );
};

type ServerContext = Layer.Success<ReturnType<typeof layerServer>> | SqlClient.SqlClient;

/** A copy of the disk and of what the model knew, taken right after one commit. */
export interface CrashPoint {
  readonly index: number;
  readonly path: string;
  readonly state: FakeWorldState;
  readonly openGates: ReadonlySet<string>;
  /** The statement that committed, for messages. */
  readonly sql: string;
}

export interface FaultServer {
  readonly world: FakeWorld;
  readonly tap: SqliteTap;
  readonly workspace: string;
  readonly orchestrator: Orchestrator.OrchestratorV2["Service"];
  readonly threads: ThreadManagementService.ThreadManagementService["Service"];
  readonly projections: ProjectionStore.ProjectionStoreV2["Service"];
  readonly sql: SqlClient.SqlClient;
  readonly context: Context.Context<ServerContext>;
  /** Sends a command the way a client does: recorded first, so a crash sends it again. */
  readonly send: (
    command: OrchestrationV2Command | OrchestrationV2ServerCommand,
  ) => Effect.Effect<Exit.Exit<unknown, unknown>>;
  readonly openGate: (name: string) => Effect.Effect<void>;
  /** Runs until nothing changes any more, letting test time pass. */
  readonly settle: (virtualSeconds?: number) => Effect.Effect<void>;
  /** Runs until `ready` holds, without letting test time pass. */
  readonly until: (what: string, ready: () => Effect.Effect<boolean>) => Effect.Effect<void>;
  /** Whether `fiber` ends within this much test time. The database may be closed by then. */
  readonly endsWithin: (
    fiber: Fiber.Fiber<unknown>,
    virtualSeconds: number,
  ) => Effect.Effect<boolean>;
  /** Ends the server as SIGKILL does: nothing gets to write anything more. */
  readonly kill: Effect.Effect<CrashPoint>;
  /** Ends the server as SIGTERM does: the shutdown finalizer runs. */
  readonly stop: Effect.Effect<CrashPoint>;
}

let template: Uint8Array | undefined;

/** Everything a harness creates lives here and goes with the scope. */
export const makeFaultFolder = Effect.acquireRelease(
  Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-faults-"))),
  (folder) => Effect.sync(() => NodeFS.rmSync(folder, { recursive: true, force: true })),
);

/** An empty database with every migration applied, which takes a while to make. */
const migratedTemplate = Effect.gen(function* () {
  if (template !== undefined) return template;
  const path = NodePath.join(yield* makeFaultFolder, "template.sqlite");
  yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.unsafe(`VACUUM INTO '${path}'`);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));
  template = NodeFS.readFileSync(path);
  return template;
}).pipe(Effect.scoped, Effect.orDie);

export interface BootOptions {
  readonly folder: string;
  readonly jobs: Jobs;
  readonly from?: CrashPoint | undefined;
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  /** Called with a copy of the disk after each commit. */
  readonly onCrashPoint?: (point: CrashPoint) => void;
  /** Called after each commit, without the cost of a copy. */
  readonly onCommit?: () => void;
  /** Gates that are open from the start of this boot. */
  readonly openGates?: ReadonlyArray<string>;
}

let databases = 0;

/** Starts the server, as `serverRuntimeStartup` does: recovery, delegated tasks, worker, queues. */
export const bootServer = Effect.fnUntraced(function* (options: BootOptions) {
  const path = NodePath.join(options.folder, `db-${databases++}.sqlite`);
  const workspace = NodePath.join(options.folder, "workspace");
  NodeFS.mkdirSync(workspace, { recursive: true });
  // A real date: many rules compare against the age of a chat.
  if (options.from === undefined) yield* TestClock.setTime(Date.parse("2026-12-01T12:00:00.000Z"));
  if (options.from === undefined) NodeFS.writeFileSync(path, yield* migratedTemplate);
  else NodeFS.copyFileSync(options.from.path, path);
  const world = new FakeWorld({
    state: options.from === undefined ? emptyState() : cloneState(options.from.state),
    boot: options.from === undefined ? 0 : (options.from.state.prompts.at(-1)?.boot ?? 0) + 1,
    jobs: options.jobs,
    openGates: new Set([...(options.from?.openGates ?? []), ...(options.openGates ?? [])]),
  });
  let commits = 0;
  let index = 0;
  const crashPoint = (sql: string): CrashPoint => {
    // The journal lives in memory, so after a commit the file alone is the whole database.
    const copy = NodePath.join(options.folder, `crash-${databases++}.sqlite`);
    NodeFS.copyFileSync(path, copy, NodeFS.constants.COPYFILE_FICLONE);
    return {
      index: index++,
      path: copy,
      state: cloneState(world.state),
      openGates: new Set(world.openGates),
      sql: sql.replaceAll(/\s+/g, " ").trim().slice(0, 160),
    };
  };
  const tap: SqliteTap = {
    refused: 0,
    onCommit: (sql) => {
      commits += 1;
      options.onCommit?.();
      options.onCrashPoint?.(crashPoint(sql));
    },
  };
  yield* Effect.addFinalizer(() => Effect.sync(untap));
  const untap = tapSqlite(path, tap);
  const scope = yield* Scope.make();
  yield* Effect.addFinalizer((exit) => Scope.close(scope, exit));
  const layerDatabase = Layer.effectDiscard(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA foreign_keys = ON`;
      yield* sql`PRAGMA synchronous = OFF`;
      yield* sql`PRAGMA journal_mode = MEMORY`;
    }),
  ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: path })));
  const context: Context.Context<ServerContext> = yield* Layer.buildWithScope(
    layerServer(world, {
      responseStreamingMode: "turn",
      continueThreadsAfterServerUpdate: true,
      providerInstances: {
        [accountA.instanceId]: { driver, enabled: true, config: {} },
        [accountB.instanceId]: { driver, enabled: true, config: {} },
      },
      ...options.settings,
    }).pipe(Layer.provideMerge(layerDatabase)),
    scope,
  ).pipe(Effect.orDie);
  const orchestrator = Context.get(context, Orchestrator.OrchestratorV2);
  world.orchestrator = orchestrator;
  const recovery = Context.get(
    context,
    ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService,
  );
  const sessions = Context.get(context, ProviderSessionManager.ProviderSessionManagerV2);
  const sql = Context.get(context, SqlClient.SqlClient);
  yield* recovery.recover.pipe(Effect.orDie);
  yield* orchestrator.recoverDelegatedTasks.pipe(Effect.orDie);
  const worker = yield* EffectWorker.runDaemon.pipe(Effect.provide(context), Effect.forkIn(scope));
  yield* orchestrator.resumeQueuedRuns.pipe(Effect.orDie);

  const quiet = Effect.gen(function* () {
    // Every fiber that can run without the clock has run once nothing commits any more.
    let still = 0;
    let seen = commits;
    while (still < 12) {
      yield* breathe;
      still = commits === seen && !diskIsBusy() ? still + 1 : 0;
      seen = commits;
    }
  });
  const stopping = sql<{ readonly open: number }>`
    SELECT COUNT(*) AS open FROM orchestration_v2_effect_outbox
    WHERE status = 'running' AND effect_type = 'provider-turn.interrupt'
  `.pipe(
    Effect.map((rows) => Number(rows[0]?.open ?? 0)),
    Effect.orDie,
  );
  const settle = Effect.fnUntraced(function* (virtualSeconds = 100) {
    const deadline = performance.now() + 5_000;
    yield* quiet;
    let calm = 0;
    while (calm < virtualSeconds || ((yield* stopping) > 0 && performance.now() < deadline)) {
      const before = commits;
      if (calm < virtualSeconds) yield* TestClock.adjust("1 second");
      yield* quiet;
      // Interrupts wait in real time for the native end of a turn.
      while ((yield* stopping) > 0 && performance.now() < deadline) {
        yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 5)));
        yield* quiet;
        if (commits === before) break;
      }
      // Skip ahead once a whole second changed nothing.
      calm = commits === before ? calm + 1 : 0;
      if (performance.now() > deadline + 25_000)
        return yield* Effect.die(new Error("The server never came to rest."));
    }
  });
  /** Waits without letting test time pass, unless the server itself is waiting for time. */
  const passTimeWhenIdle = () => {
    let idle = 0;
    let seen = commits;
    return Effect.suspend(() => {
      idle = commits === seen && !diskIsBusy() ? idle + 1 : 0;
      seen = commits;
      return idle < 50 ? breathe : Effect.andThen(breathe, TestClock.adjust("1 second"));
    });
  };
  const until: FaultServer["until"] = Effect.fnUntraced(function* (what, ready) {
    const deadline = performance.now() + 10_000;
    const waiting = passTimeWhenIdle();
    while (!(yield* ready())) {
      if (performance.now() > deadline)
        return yield* Effect.die(new Error(`Timed out waiting for ${what}`));
      yield* waiting;
    }
  });
  const endsWithin: FaultServer["endsWithin"] = Effect.fnUntraced(
    function* (fiber, virtualSeconds) {
      const deadline = (yield* Clock.currentTimeMillis) + virtualSeconds * 1_000;
      const waiting = passTimeWhenIdle();
      while (fiber.pollUnsafe() === undefined) {
        if ((yield* Clock.currentTimeMillis) >= deadline) return false;
        yield* waiting;
      }
      return true;
    },
  );
  const copyNow = Effect.sync(() => crashPoint("the test"));
  return {
    world,
    tap,
    workspace,
    orchestrator,
    threads: Context.get(context, ThreadManagementService.ThreadManagementService),
    projections: Context.get(context, ProjectionStore.ProjectionStoreV2),
    sql,
    context,
    send: Effect.fnUntraced(function* (command) {
      if (!world.state.sent.some((sent) => sent.commandId === command.commandId))
        world.state.sent.push(command);
      for (let tries = 0; ; tries += 1) {
        const refused = tap.refused;
        const sending = yield* Effect.forkChild(
          orchestrator.dispatch(command as OrchestrationV2ServerCommand),
        );
        const waiting = passTimeWhenIdle();
        while (sending.pollUnsafe() === undefined) yield* waiting;
        const exit = yield* Fiber.await(sending);
        // The user sees that it could not be saved and presses Send again.
        if (Exit.isSuccess(exit) || tries >= 60 || tap.refused === refused) return exit;
        yield* TestClock.adjust("2 seconds");
      }
    }),
    openGate: (name) =>
      Effect.suspend(() => {
        world.openGates.add(name);
        return Deferred.succeed(world.gate(name), undefined).pipe(Effect.asVoid);
      }),
    settle,
    until,
    endsWithin,
    kill: copyNow.pipe(
      Effect.tap(() =>
        Effect.suspend(() => {
          tap.refuse = () => new Error("The server was killed.");
          return Scope.close(scope, Exit.void);
        }),
      ),
    ),
    stop: Effect.gen(function* () {
      const before = cloneState(world.state).native;
      yield* recovery.beginShutdown;
      yield* Fiber.interrupt(worker);
      yield* recovery.prepareForShutdown.pipe(
        Effect.ensuring(sessions.shutdown),
        Effect.andThen(recovery.reconcile("shutdown")),
        Effect.catchCause((cause) =>
          isProviderStorageFailure(cause) ? Effect.void : Effect.die(Cause.squash(cause)),
        ),
      );
      // A turn the stop interrupted, as it could not be saved, is cut and not given up.
      for (const [id, { jobs }] of world.state.native)
        for (const [job, next] of jobs)
          if (next === Infinity) jobs.set(job, before.get(id)?.jobs.get(job) ?? next);
      // Nobody saw what the model began but the server had not stored, so its prompt may come again.
      for (const prompt of world.state.prompts) {
        const seen = yield* sql`
          SELECT 1 FROM orchestration_v2_projection_turn_items
          WHERE run_id = ${prompt.runId} AND provider_turn_id IS NOT NULL
        `.pipe(Effect.orDie);
        if (seen.length === 0) prompt.acted = false;
      }
      const point = yield* copyNow;
      yield* Scope.close(scope, Exit.void);
      return point;
    }),
  } satisfies FaultServer;
});

/** Sends every command again, as clients do for what they never heard back about. */
export const reconnectClients = (server: FaultServer) =>
  Effect.forEach([...server.world.state.sent], (command) => server.send(command), {
    discard: true,
  });

export const createProject = (server: FaultServer) =>
  Context.get(server.context, ProjectService.ProjectService)
    .create({
      commandId: CommandId.make("create-project"),
      projectId: faultProjectId,
      title: "Faults",
      workspaceRoot: server.workspace,
    })
    .pipe(Effect.orDie);

export const createThread = (threadId: ThreadId): OrchestrationV2Command => ({
  type: "thread.create",
  createdBy: "user",
  creationSource: "web",
  commandId: CommandId.make(`create:${threadId}`),
  threadId,
  projectId: faultProjectId,
  title: "Chat",
  modelSelection: accountA,
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
});

export const userMessage = (
  threadId: ThreadId,
  text: string,
  mode: "auto" | "steer" | "queue" = "auto",
): OrchestrationV2Command => ({
  type: "message.dispatch",
  createdBy: "user",
  creationSource: "web",
  commandId: CommandId.make(`send:${threadId}:${text}`),
  threadId,
  messageId: MessageId.make(`message:${threadId}:${text}`),
  text,
  attachments: [],
  ...(mode === "queue"
    ? { dispatchMode: { type: "queue_after_active" as const } }
    : { deliveryIntent: mode, dispatchMode: { type: "start_immediately" as const } }),
});

/** Answers every open question and approval, as a person who came back to the app would. */
export const answerRequests = Effect.fnUntraced(function* (server: FaultServer) {
  const threads = yield* server.sql<{ readonly thread_id: string }>`
    SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL
  `.pipe(Effect.orDie);
  let answered = 0;
  for (const row of threads) {
    const threadId = ThreadId.make(row.thread_id);
    const { runtimeRequests } = yield* server.projections
      .getThreadRecords(threadId, ["runtimeRequests"])
      .pipe(Effect.orDie);
    for (const request of runtimeRequests) {
      if (request.status !== "pending") continue;
      const exit = yield* server.send({
        type: "runtime-request.respond",
        commandId: CommandId.make(`respond:${request.id}`),
        threadId,
        requestId: request.id,
        ...(request.kind === "user_input"
          ? { answers: { q: "Red" } }
          : { decision: "accept" as const }),
      });
      if (Exit.isSuccess(exit)) answered += 1;
    }
  }
  return answered;
});

const ACTIVE = new Set(["preparing", "starting", "running", "waiting"]);

/**
 * What a person would call stuck: anything a chat still shows as working while the model
 * rests. A Stop that races a start may leave the model side of an ended run marked running,
 * which nothing reads and the next start clears; `restarted` counts that as well.
 */
export const findStuckWork = Effect.fnUntraced(function* (
  server: FaultServer,
  { restarted = true }: { readonly restarted?: boolean } = {},
) {
  const problems: Array<string> = [];
  const threads = yield* server.sql<{ readonly thread_id: string }>`
    SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL
  `.pipe(Effect.orDie);
  for (const row of threads) {
    const threadId = ThreadId.make(row.thread_id);
    const projection = yield* server.projections.getThreadProjection(threadId).pipe(Effect.orDie);
    const note = (text: string) => problems.push(`${threadId}: ${text}`);
    const cards = new Set(
      projection.runtimeRequests
        .filter((request) => request.status === "pending")
        .flatMap((request) => {
          if (request.responseCapability.type !== "message")
            note(`request ${request.id} is pending on a model that is gone or idle`);
          return [request.nodeId as string];
        }),
    );
    for (const run of projection.runs) {
      if (!ACTIVE.has(run.status) && server.world.working.has(run.id))
        note(`run ${run.ordinal} is ${run.status} but the model still works on it`);
      if (ACTIVE.has(run.status)) note(`run ${run.ordinal} is ${run.status}`);
      if (run.status === "queued" && run.queueHeld !== true) note(`run ${run.ordinal} is queued`);
      if (run.status === "queued" && run.queueHeld === true)
        note(`run ${run.ordinal} is held (${run.queueHoldReason?.kind ?? "no reason"})`);
    }
    for (const attempt of projection.attempts)
      if (["pending", "running"].includes(attempt.status)) note(`attempt is ${attempt.status}`);
    for (const turn of projection.providerTurns)
      if (restarted && ["pending", "running"].includes(turn.status))
        note(`provider turn is ${turn.status}`);
    for (const node of projection.nodes)
      if (OPEN.has(node.status) && !cards.has(node.id)) note(`node ${node.kind} is ${node.status}`);
    for (const item of projection.turnItems)
      if (OPEN.has(item.status) && !(item.nodeId !== null && cards.has(item.nodeId)))
        note(`item ${item.type} is ${item.status}`);
    for (const message of projection.messages)
      if (message.streaming) note(`message ${message.id} is still streaming`);
    for (const task of projection.subagents) {
      if (OPEN.has(task.status)) note(`subagent ${task.title} is ${task.status}`);
      if (task.childThreadId === null) continue;
      const { runs } = yield* server.projections
        .getThreadRecords(task.childThreadId, ["runs"])
        .pipe(Effect.orDie);
      const last = runs.at(-1)?.status;
      if (last === "completed" && task.status !== last)
        note(`subagent ${task.title} did its work but shows as ${task.status}`);
    }
    for (const thread of projection.providerThreads)
      if (restarted && thread.status === "active") note(`provider thread is active`);
  }
  const effects = yield* server.sql<{ readonly effect_type: string; readonly status: string }>`
    SELECT effect_type, status FROM orchestration_v2_effect_outbox
    WHERE status IN ('pending', 'running')
  `.pipe(Effect.orDie);
  for (const effect of effects) problems.push(`effect ${effect.effect_type} is ${effect.status}`);
  return problems;
});

/**
 * How often the model took these prompts in. One it had not acted on when the server died
 * is still in its transcript, so a later turn there reads it, and sending it again is no harm.
 */
export const timesHeard = (state: FakeWorldState, prompts: ReadonlyArray<Prompt>) => {
  const acted = prompts.filter((prompt) => prompt.acted).length;
  if (acted > 0) return acted;
  return prompts.some((prompt) =>
    state.prompts
      .slice(state.prompts.indexOf(prompt) + 1)
      .some((later) => later.acted && later.nativeThreadId === prompt.nativeThreadId),
  )
    ? 1
    : 0;
};

export const jobPrompts = (state: FakeWorldState, job: string) =>
  state.prompts.filter((prompt) => jobsIn(prompt.text).includes(job));
export const promptsWith = (state: FakeWorldState, text: string) =>
  state.prompts.filter((prompt) => prompt.text.includes(text));
export const timesFinished = (state: FakeWorldState, job: string) =>
  state.finished.filter((entry) => entry.job === job).length;
export const describePrompts = (state: FakeWorldState) =>
  state.prompts
    .map(
      (prompt) =>
        `  boot ${prompt.boot} ${prompt.kind}${prompt.acted ? "" : " (cut unread)"} ${prompt.threadId}: ${JSON.stringify(prompt.text.slice(0, 400))}`,
    )
    .join("\n");

/** A pending request's id on a thread, once it shows. */
export const pendingRequest = (server: FaultServer, threadId: ThreadId) =>
  server.projections.getThreadRecords(threadId, ["runtimeRequests"]).pipe(
    Effect.map(({ runtimeRequests }) =>
      Option.fromNullishOr(runtimeRequests.find((request) => request.status === "pending")),
    ),
    Effect.orDie,
  );
