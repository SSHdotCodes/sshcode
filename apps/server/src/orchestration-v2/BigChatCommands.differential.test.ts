import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

// Stop, archive, deliveries and new subagents read only the rows they decide by. Here the same
// random chats and commands also run on a store that ignores those narrow filters and reads the
// whole chat; every event, effect and refusal must be the same.
const instance = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId: instance, model: "gpt-5.1-codex" };
const adapter = {
  instanceId: instance,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Runs here never reach a provider"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const wholeChatStore = Layer.effect(
  ProjectionStore.ProjectionStoreV2,
  Effect.map(ProjectionStore.ProjectionStoreV2, (store) =>
    ProjectionStore.ProjectionStoreV2.of({
      ...store,
      getThreadRecords: (threadId, fields, filter) => {
        if (filter === undefined) return store.getThreadRecords(threadId, fields);
        const {
          stopWork: _stopWork,
          resultDeliveryRunsOnly: _resultDeliveryRunsOnly,
          scheduledRetryRunsOnly: _scheduledRetryRunsOnly,
          providerThreadRunIds: _providerThreadRunIds,
          messageDelivery,
          ...rest
        } = filter;
        return store.getThreadRecords(threadId, fields, {
          ...rest,
          ...(messageDelivery === undefined
            ? {}
            : {
                messageIds:
                  messageDelivery.messageId === undefined ? [] : [messageDelivery.messageId],
              }),
        });
      },
      getMessageDispatchProjection: (threadId, input) =>
        store.getMessageDispatchProjection(threadId, {
          ...input,
          needsRunHistory: input.needsRunHistory || input.resultDeliveryOf !== undefined,
        }),
    }),
  ),
).pipe(Layer.provide(ProjectionStore.layer));

const layerWith = (projectionStoreLayer: typeof ProjectionStore.layer) => {
  const layerDatabase = SqlitePersistence.layerMemory;
  return Layer.mergeAll(
    layerDatabase,
    projectionStoreLayer.pipe(Layer.provide(layerDatabase)),
    ProviderReplayHarness.layerWithRegistry(
      { name: "big-chat-commands" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      { databaseLayer: layerDatabase, projectionStoreLayer, runEffectWorker: false },
    ),
  );
};

function prng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const LIVE = new Set(["preparing", "starting", "running", "waiting", "queued"]);

/** Everything one seed did: the events and effects it stored and how each command ended. */
const play = (seed: number, layer: ReturnType<typeof layerWith>) =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sql = yield* SqlClient.SqlClient;
    const random = prng(seed);
    const chance = (share: number) => random() < share;
    const int = (below: number) => Math.floor(random() * below);
    const pick = <A>(values: ReadonlyArray<A>) => values[int(values.length)]!;
    const start = yield* DateTime.now;
    const at = (seconds: number) => DateTime.add(start, { seconds: seconds - 10_000 });

    const lead = ThreadId.make(`thread:${seed}:lead`);
    const children = [0, 1, 2].map((n) => ThreadId.make(`thread:${seed}:child:${n}`));
    const outcomes: Array<string> = [];
    let commands = 0;
    // Lets every follow-up run to its end; the longest chain here takes far fewer turns.
    const followUps = Effect.repeat(Effect.yieldNow, { times: 200 });
    const settle = followUps.pipe(
      Effect.andThen(TestClock.adjust("3 seconds")),
      Effect.andThen(followUps),
    );
    const run = (command: Record<string, unknown> & { readonly type: string }) =>
      Effect.gen(function* () {
        const commandId = CommandId.make(`command:${seed}:${commands++}`);
        const exit = yield* Effect.exit(
          orchestrator.dispatch({ ...command, commandId } as OrchestrationV2ServerCommand),
        );
        const name = command.delegatedCompletion === undefined ? command.type : "result.dispatch";
        outcomes.push(
          `${name} ${Exit.isSuccess(exit) ? "ok" : String(exit.cause.toString()).split("\n")[0]}`,
        );
        yield* settle;
      });

    for (const threadId of [lead, ...children]) {
      yield* run({
        type: "thread.create",
        threadId,
        projectId: ProjectId.make("project:differential"),
        title: threadId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
    }

    let events = 0;
    const apply = (event: Record<string, unknown> & { readonly type: string }) =>
      store.apply({
        id: EventId.make(`event:${seed}:${events++}`),
        threadId: lead,
        occurredAt: start,
        ...event,
      } as OrchestrationV2DomainEvent);

    const runId = (n: number) => RunId.make(`run:${seed}:${n}`);
    const rootId = (n: number) => NodeId.make(`node:${seed}:${n}`);
    const attemptId = (n: number) => RunAttemptId.make(`attempt:${seed}:${n}`);
    const taskId = (n: number) => NodeId.make(`task:${seed}:${n}`);
    const providerThreadId = (n: number) => ProviderThreadId.make(`provider-thread:${seed}:${n}`);
    // Reads always include the newest 16 runs, so most of the chat must be older.
    const count = 40 + int(30);
    const providerThreads = 1 + int(8);
    const tasks: Array<OrchestrationV2Subagent> = [];
    // One turn at most is running, as in a real chat.
    const live = chance(0.6) ? count - int(3) : 0;
    const statusOf = (n: number): OrchestrationV2Run["status"] =>
      n === live
        ? pick(["running", "running", "running", "waiting", "starting", "preparing"])
        : live > 0 && n > live
          ? "queued"
          : live === 0 && n > count - 3 && chance(0.4)
            ? "failed"
            : pick([
                "completed",
                "completed",
                "completed",
                "completed",
                "failed",
                "interrupted",
                "cancelled",
                "rolled_back",
                ...(n > count - 6 ? (["queued", "queued"] as const) : []),
              ]);
    const statuses = Array.from({ length: count + 1 }, (_, n) =>
      n === 0 ? "queued" : statusOf(n),
    );
    const threadOf = Array.from({ length: count + 1 }, () => int(providerThreads));
    // Which later run carries which earlier run's subagent results.
    const carries = new Map<number, number>();
    for (let n = 3; n <= count; n++) if (chance(0.2)) carries.set(n, 1 + int(n - 1));

    for (let n = 1; n <= count; n++) {
      for (let t = int(3); t > 0; t--) {
        const native = chance(0.3);
        const remote = !native && chance(0.25);
        const running = chance(n > count - 5 ? 0.5 : 0.08);
        const status = running
          ? pick(["running", "pending", "waiting"] as const)
          : pick(["completed", "completed", "failed", "cancelled", "interrupted"] as const);
        tasks.push({
          id: taskId(tasks.length),
          threadId: lead,
          runId: chance(0.06) ? null : runId(n),
          parentNodeId: rootId(n),
          origin: native ? "provider_native" : "app_owned",
          createdBy: "agent",
          driver,
          providerInstanceId: instance,
          providerThreadId: native && chance(0.5) ? providerThreadId(threadOf[n]!) : null,
          childThreadId: native && chance(0.5) ? null : pick(children),
          ...(remote ? { remote: { environmentId: EnvironmentId.make("environment:far") } } : {}),
          nativeTaskRef: native
            ? { driver, nativeId: `native:${tasks.length}`, strength: "strong" }
            : null,
          prompt: "Look at the build",
          title: "Build",
          model: null,
          ...(native ? {} : { completionWake: pick(["always", "settled_only"] as const) }),
          ...(native || chance(0.15)
            ? {}
            : {
                completionDelivery: {
                  // Stop can drop the result of a subagent that still works.
                  state: running
                    ? pick(["pending", "pending", "disposed", "acknowledged"] as const)
                    : pick([
                        "pending",
                        "claimed",
                        "acknowledged",
                        "delivered",
                        "disposed",
                      ] as const),
                  observedByRunId: null,
                },
              }),
          status,
          result: running ? null : "Done",
          startedAt: at(n * 10 + t),
          completedAt: running ? null : at(n * 10 + 5),
          updatedAt: at(n * 10 + 5),
        });
      }
    }
    const spawnedBy = (n: number) =>
      tasks.filter((task) => task.origin === "app_owned" && task.runId === runId(n));

    for (let n = 0; n < providerThreads; n++) {
      yield* apply({
        type: "provider-session.attached",
        payload: {
          id: ProviderSessionId.make(`session:${seed}:${n}`),
          driver,
          providerInstanceId: instance,
          status: "ready",
          cwd: "/tmp",
          model: modelSelection.model,
          capabilities: CodexProviderCapabilitiesV2,
          createdAt: start,
          updatedAt: start,
          lastError: null,
        },
      });
      yield* apply({
        type: "provider-thread.updated",
        payload: {
          id: providerThreadId(n),
          driver,
          providerInstanceId: instance,
          providerSessionId: chance(0.8) ? ProviderSessionId.make(`session:${seed}:${n}`) : null,
          appThreadId: lead,
          ownerNodeId: null,
          nativeThreadRef: { driver, nativeId: `native-thread:${n}`, strength: "strong" },
          nativeConversationHeadRef: null,
          status: pick(["idle", "active"]),
          firstRunOrdinal: 1,
          lastRunOrdinal: count,
          handoffIds: [],
          forkedFrom: null,
          pendingBackgroundTasks: chance(0.4)
            ? [
                {
                  taskId: `background:${n}`,
                  kind: pick(["command", "subagent"]),
                  description: "Build",
                  ...(chance(0.7) ? { runId: runId(1 + int(count)) } : {}),
                },
              ]
            : [],
          contextUsage: null,
          nativeMetadata: null,
          goal: null,
          createdAt: start,
          updatedAt: start,
        },
      });
    }

    for (let n = 1; n <= count; n++) {
      const status = statuses[n]!;
      const queued = status === "queued";
      const ended = !LIVE.has(status);
      const parent = carries.get(n);
      const carried = parent === undefined ? [] : spawnedBy(parent).map((task) => task.id);
      const messageId = MessageId.make(`message:${seed}:${n}`);
      const delivers = [...carries].findLast(([, from]) => from === n)?.[0];
      // A run mostly continues one shortly before it.
      const earlier =
        n > 1 ? runId(chance(0.4) ? Math.max(1, n - 1 - int(3)) : 1 + int(n - 1)) : undefined;
      // The newest runs are often a chain of continuations.
      const link = random() * (n > count - 6 || carries.has(n) ? 0.4 : 1);
      const common = {
        runId: runId(n),
        nodeId: rootId(n),
        providerInstanceId: instance,
      };
      yield* apply({
        type: "message.updated",
        ...common,
        payload: {
          id: messageId,
          threadId: lead,
          runId: runId(n),
          nodeId: rootId(n),
          role: "user",
          text: `Step ${n}`,
          attachments: [],
          streaming: false,
          createdBy: parent === undefined ? "user" : "agent",
          creationSource: parent === undefined ? "web" : "server",
          createdAt: at(n * 10),
          updatedAt: at(n * 10),
          ...(parent === undefined
            ? {}
            : {
                delegatedCompletion: {
                  parentRunId: runId(parent),
                  generation: 1,
                  taskIds: carried,
                },
              }),
        },
      });
      yield* apply({
        type: "run.created",
        ...common,
        payload: {
          id: runId(n),
          threadId: lead,
          ordinal: n,
          providerInstanceId: instance,
          modelSelection,
          providerThreadId: queued ? null : providerThreadId(threadOf[n]!),
          userMessageId: messageId,
          rootNodeId: rootId(n),
          activeAttemptId: attemptId(n),
          status,
          ...(queued ? { queuePosition: n, ...(chance(0.3) ? { queueHeld: true } : {}) } : {}),
          requestedAt: at(n * 10),
          startedAt: queued || status === "preparing" ? null : at(n * 10 + 1),
          completedAt: ended ? at(n * 10 + 5) : null,
          checkpointId: null,
          contextHandoffId: null,
          ...(earlier === undefined
            ? {}
            : link < 0.12
              ? { providerRetryContinuationOfRunId: earlier }
              : link < 0.24
                ? {
                    restartContinuationOfRunId: earlier,
                    ...(chance(0.5) ? { accountMoveContinuation: true as const } : {}),
                  }
                : link < 0.32
                  ? { delegatedLimitContinuationOfRunId: earlier }
                  : {}),
          ...(status === "failed" && chance(0.5)
            ? {
                automaticProviderRetry: {
                  attempt: 1,
                  status: pick(["scheduled", "started", "exhausted"]),
                  scheduledAt: DateTime.formatIso(at(n * 10 + 60)),
                },
              }
            : {}),
          ...(spawnedBy(n).length === 0 || chance(0.2)
            ? {}
            : {
                delegatedCompletion: {
                  disposition: pick(["open", "open", "open", "stopped", "disposed"]),
                  nextGeneration: 2,
                  delivery: chance(0.3)
                    ? null
                    : {
                        generation: 1,
                        // Most offers are still to be sent; one can already be a message.
                        messageId: MessageId.make(
                          delivers === undefined
                            ? `offer:${seed}:${n}`
                            : `message:${seed}:${delivers}`,
                        ),
                        // A follow-up can add a task of another run.
                        taskIds: [
                          ...spawnedBy(n).map((task) => task.id),
                          ...(chance(0.3) ? [pick(tasks).id] : []),
                        ],
                      },
                },
              }),
        } satisfies OrchestrationV2Run,
      });
      yield* apply({
        type: "run-attempt.created",
        ...common,
        payload: {
          id: attemptId(n),
          runId: runId(n),
          attemptOrdinal: 1,
          rootNodeId: rootId(n),
          providerInstanceId: instance,
          providerThreadId: providerThreadId(threadOf[n]!),
          providerTurnId: null,
          reason: "initial",
          status: queued ? "pending" : ended ? "completed" : "running",
          startedAt: queued ? null : at(n * 10 + 1),
          completedAt: ended ? at(n * 10 + 5) : null,
        },
      });
      yield* apply({
        type: "node.updated",
        ...common,
        payload: {
          id: rootId(n),
          threadId: lead,
          runId: runId(n),
          parentNodeId: null,
          rootNodeId: rootId(n),
          kind: "root_turn",
          status: queued ? "pending" : ended ? "completed" : "running",
          countsForRun: true,
          providerThreadId: queued ? null : providerThreadId(threadOf[n]!),
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: at(n * 10 + 1),
          completedAt: ended ? at(n * 10 + 5) : null,
        },
      });
      if (!queued && chance(0.9)) {
        yield* apply({
          type: "provider-turn.updated",
          ...common,
          payload: {
            id: ProviderTurnId.make(`turn:${seed}:${n}`),
            providerThreadId: providerThreadId(threadOf[n]!),
            nodeId: rootId(n),
            runAttemptId: attemptId(n),
            nativeTurnRef: { driver, nativeId: `native-turn:${n}`, strength: "strong" },
            ordinal: n,
            status: ended ? "completed" : "running",
            startedAt: at(n * 10 + 1),
            completedAt: ended ? at(n * 10 + 5) : null,
          },
        });
      }
      const item = (slot: number, payload: Record<string, unknown>) =>
        apply({
          type: "turn-item.updated",
          ...common,
          payload: {
            id: TurnItemId.make(`item:${seed}:${n}:${slot}`),
            threadId: lead,
            runId: runId(n),
            nodeId: rootId(n),
            providerThreadId: queued ? null : providerThreadId(threadOf[n]!),
            providerTurnId: queued ? null : ProviderTurnId.make(`turn:${seed}:${n}`),
            nativeItemRef: { driver, nativeId: `native-item:${n}:${slot}`, strength: "strong" },
            parentItemId: null,
            ordinal: n * 100 + slot,
            title: null,
            startedAt: at(n * 10 + 1),
            completedAt: null,
            updatedAt: at(n * 10 + 1),
            ...payload,
          } as OrchestrationV2TurnItem,
        });
      yield* item(0, {
        type: "user_message",
        status: queued ? "pending" : "completed",
        messageId,
        text: `Step ${n}`,
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        inputIntent: queued ? "queued_turn" : "turn_start",
      });
      if (!queued && chance(0.25))
        yield* item(1, {
          type: "command_execution",
          status: pick(["running", "completed"]),
          input: "make",
        });
      // A run cut by a restart, or one whose agent may still go on by itself.
      const goesOn =
        (status === "interrupted" || status === "cancelled") && chance(0.6)
          ? (["restart-continuation", "provider-runtime.continue"] as const)
          : status === "completed" && chance(0.15)
            ? (["provider-continuation", "provider-continuation.await"] as const)
            : undefined;
      if (goesOn !== undefined) {
        const [prefix, type] = goesOn;
        const when = DateTime.formatIso(start);
        yield* sql`
          INSERT INTO orchestration_v2_effect_outbox (
            effect_id, command_id, thread_id, effect_type, payload_json, status, attempt_count,
            available_at, created_at, updated_at
          ) VALUES (
            ${`effect:${prefix}:${runId(n)}`}, ${`seed:${n}`}, ${lead}, ${type},
            ${`{"type":"${type}","sourceRunId":"${runId(n)}"}`}, 'pending', 0, ${when}, ${when}, ${when}
          )`;
      }
      if (status === "failed")
        yield* item(2, {
          type: "error",
          status: "failed",
          failure: {
            class: pick(["usage_limit", "usage_limit", "unknown"]),
            message: "Stopped early",
            code: null,
            retryable: null,
            resetAt: DateTime.formatIso(at(20_000)),
          },
        });
    }

    for (const [index, task] of tasks.entries()) {
      const node = {
        id: task.id,
        threadId: lead,
        // A follow-up can move a task to a later run than its node's.
        runId: chance(0.1) ? runId(1 + int(count)) : task.runId,
        parentNodeId: task.parentNodeId,
        rootNodeId: task.parentNodeId,
        kind: "subagent",
        status: task.status,
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: task.startedAt,
        completedAt: task.completedAt,
      };
      yield* apply({ type: "node.updated", nodeId: task.id, payload: node });
      yield* apply({ type: "subagent.updated", nodeId: task.id, payload: task });
      yield* apply({
        type: "turn-item.updated",
        nodeId: task.id,
        payload: {
          id: TurnItemId.make(`item:${seed}:task:${index}`),
          threadId: lead,
          runId: task.runId,
          nodeId: task.id,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 10_000 + index,
          title: "Build",
          startedAt: task.startedAt,
          completedAt: task.completedAt,
          updatedAt: task.updatedAt,
          type: "subagent",
          status: task.status,
          subagentId: task.id,
          origin: task.origin,
          driver,
          providerInstanceId: instance,
          childThreadId: task.childThreadId,
          prompt: task.prompt,
          result: task.result,
        },
      });
    }

    for (let step = 0; step < 14; step++) {
      const { runs } = yield* store.getThreadRecords(lead, ["runs"]);
      const active = runs.find((row) => ["starting", "running", "waiting"].includes(row.status));
      const queued = runs.filter((row) => row.status === "queued");
      const delivering = runs.flatMap((row) => {
        const delivery = row.delegatedCompletion?.delivery;
        return delivery ? [{ parentRunId: row.id, ...delivery }] : [];
      });
      const send = (extra: Record<string, unknown>) =>
        run({
          type: "message.dispatch",
          threadId: lead,
          messageId: MessageId.make(`sent:${seed}:${step}`),
          text: `Sent ${step}`,
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          dispatchMode: { type: "queue_after_active" },
          ...extra,
        });
      // Many chats start with a result arriving, some of them right after a usage limit.
      const roll = step === 0 && chance(0.4) ? 0.6 : random();
      if (roll < 0.14) yield* run({ type: "thread.stop", threadId: lead });
      else if (roll < 0.34) {
        // Stop can also name a run that others already continue.
        const retrying = runs.filter((row) => row.automaticProviderRetry?.status === "scheduled");
        let target =
          retrying.length > 0 && chance(0.25)
            ? pick(retrying)
            : active !== undefined && chance(0.8)
              ? active
              : pick(runs);
        for (let back = chance(0.5) ? 1 + int(3) : 0; back > 0; back--) {
          const from =
            target.providerRetryContinuationOfRunId ??
            target.restartContinuationOfRunId ??
            target.delegatedLimitContinuationOfRunId;
          target = runs.find((row) => row.id === from) ?? target;
        }
        yield* run({
          type: "run.interrupt",
          threadId: lead,
          runId: target.id,
          ...(chance(0.6) ? { holdQueue: true } : chance(0.3) ? { keepHelpers: true } : {}),
        });
      } else if (roll < 0.46) {
        const n = 1 + int(count);
        yield* run({
          type: "thread.background-work.settle",
          threadId: lead,
          providerThreadId: providerThreadId(threadOf[n]!),
          providerTurnId: ProviderTurnId.make(`turn:${seed}:${n}`),
          ...(tasks.length > 0 && chance(0.5)
            ? {
                subagent: {
                  id: pick(tasks).id,
                  stoppedAt: start,
                  outcome: {
                    status: pick(["completed", "failed", "cancelled"]),
                    completedAt: start,
                    result: "Stopped",
                  },
                },
              }
            : {}),
        });
      } else if (roll < 0.54 && queued.length > 0)
        yield* run({ type: "queued-run.cancel", threadId: lead, runId: pick(queued).id });
      else if (roll < 0.7 && delivering.length > 0) {
        const { parentRunId, generation, messageId, taskIds } = pick(delivering);
        if (!messageId.startsWith("offer:"))
          yield* run({ type: "notification.delivery.accept", threadId: lead, messageId });
        else
          yield* send({
            messageId,
            createdBy: "agent",
            creationSource: "server",
            delegatedCompletion: { parentRunId, generation, taskIds },
            notification: {
              source: { kind: "delegated_task", taskIds },
              outcome: "completed",
              summary: "Finished",
            },
          });
      } else if (roll < 0.74 && tasks.length > 0)
        yield* run({
          type: "delegated_task.completion-delivery.acknowledge",
          parentThreadId: lead,
          taskId: pick(tasks).id,
          observedByRunId: active?.id ?? null,
        });
      else if (roll < 0.8) {
        const from = active ?? pick(runs);
        yield* run({
          type: "delegated_task.request",
          parentThreadId: lead,
          parentRunId: from.id,
          parentNodeId: from.rootNodeId,
          task: `Subagent ${step}`,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          createdBy: chance(0.7) ? "agent" : "user",
          creationSource: "mcp",
          completionWake: "always",
        });
      } else if (roll < 0.84) {
        yield* run({ type: "thread.archive", threadId: lead });
        yield* run({ type: "thread.unarchive", threadId: lead });
      } else if (roll < 0.88)
        yield* run({ type: chance(0.5) ? "thread.settle" : "queue.resume", threadId: lead });
      else if (active !== undefined && chance(0.5))
        yield* send({
          dispatchMode: {
            type: chance(0.5) ? "steer_active" : "restart_active",
            targetRunId: active.id,
          },
        });
      else yield* send(chance(0.5) ? { dispatchMode: { type: "start_immediately" } } : {});
    }

    // Event ids are random; number them by their first appearance.
    const names = new Map<string, string>();
    const plain = (text: string) =>
      text.replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, (id) => {
        const name = names.get(id) ?? `random-${names.size}`;
        names.set(id, name);
        return name;
      });
    const stored = yield* sql<{ readonly row: string }>`
      SELECT event_type || ' ' || stream_id || ' ' || ifnull(command_id, '') || ' ' || payload_json AS row
      FROM orchestration_events ORDER BY sequence`;
    const effects = yield* sql<{ readonly row: string }>`
      SELECT effect_id || ' ' || status || ' ' || payload_json AS row
      FROM orchestration_v2_effect_outbox ORDER BY created_at, effect_id`;
    return {
      outcomes,
      events: stored.map(({ row }) => plain(row)),
      effects: effects.map(({ row }) => plain(row)),
    };
  }).pipe(
    Effect.provide(layer),
    // Set before the services start, so no timer of theirs has decades to catch up on.
    (played) => Effect.andThen(TestClock.setTime(Date.UTC(2026, 8, 4, 12)), played),
    Effect.provide(TestClock.layer()),
  );

/** Fewer let mistakes through: leaving out some of the rows shows only after 60 chats. */
const SEEDS = 70;

it.effect(
  "commands decide the same from the rows they name as from the whole chat",
  () =>
    Effect.gen(function* () {
      const accepted = new Map<string, number>();
      for (let seed = 1; seed <= SEEDS; seed++) {
        const narrow = yield* play(seed, layerWith(ProjectionStore.layer));
        const whole = yield* play(seed, layerWith(wholeChatStore));
        assert.deepStrictEqual(narrow, whole, `seed ${seed}`);
        for (const outcome of narrow.outcomes) {
          const [type, result] = outcome.split(" ");
          if (result === "ok") accepted.set(type!, (accepted.get(type!) ?? 0) + 1);
        }
      }
      // A command that is always refused would prove nothing.
      for (const type of [
        "thread.stop",
        "run.interrupt",
        "thread.background-work.settle",
        "queued-run.cancel",
        "notification.delivery.accept",
        "delegated_task.request",
        "thread.archive",
        "message.dispatch",
        "result.dispatch",
      ])
        assert.isAtLeast(accepted.get(type) ?? 0, 5, type);
    }),
  // 70 random chats, each played twice: over a minute of pure computing.
  { timeout: 600_000 },
);
