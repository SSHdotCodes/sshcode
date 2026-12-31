import { assert, it } from "@effect/vitest";
import {
  ContextHandoffId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { latestNativeContextUsage } from "@t3tools/provider-core/server/handoffBudget";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as MediaLimitRecovery from "./MediaLimitRecoveryWorker.ts";
import { nativeContextState } from "./nativeContextState.ts";
import { resultsForNextTurn } from "./NotificationMailbox.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { runsToRetell } from "./ProviderTurnStartService.ts";
import {
  messageIdsWithoutNotes,
  continuesAccountMove,
  isRestartNoteContinuation,
  pendingRestartCancelledBackgroundWork,
} from "./RestartBackgroundNote.ts";
import { wholeTurnStartHistory } from "./turnStartHistory.ts";

// Differential check: every decision a turn start makes from the runs it reads must equal the
// one it makes from the chat's whole history.
const t0 = DateTime.makeUnsafe("2026-12-01T12:00:00Z");
const at = (seconds: number) => DateTime.add(t0, { seconds });
const antigravity = ProviderDriverKind.make("antigravity");
const instances = [ProviderInstanceId.make("one"), ProviderInstanceId.make("two")];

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

type Context = Pick<
  OrchestrationV2ThreadProjection,
  "runs" | "attempts" | "providerTurns" | "contextHandoffs" | "messages" | "providerThreads"
>;

const isCompact = (message: OrchestrationV2ConversationMessage) =>
  message.attachments.length === 0 && message.text.trim().toLowerCase() === "/compact";

/** What ProviderTurnStartService works out from the runs, one entry per place it does. */
const decisions = (context: Context, runId: RunId) => {
  const { runs, attempts, providerTurns, contextHandoffs, messages } = context;
  const run = runs.find((row) => row.id === runId)!;
  const providerThread = context.providerThreads.find((row) => row.id === run.providerThreadId)!;
  const message = messages.find((row) => row.id === run.userMessageId)!;
  const nativeId = providerThread.nativeThreadRef?.nativeId;
  const nativeThreads = new Set(
    context.providerThreads
      .filter((row) => row.ownerNodeId === null && row.nativeThreadRef !== null)
      .map((row) => row.id),
  );
  const handoffs = contextHandoffs.filter(
    (handoff) =>
      handoff.status === "ready" &&
      (handoff.targetRunId === run.id ||
        (handoff.toProviderThreadId === run.providerThreadId &&
          runs.some(
            (source) =>
              source.id === handoff.targetRunId &&
              (source.status === "failed" ||
                source.status === "interrupted" ||
                (source.status === "cancelled" &&
                  (source.startedAt !== null ||
                    runs.some((row) => row.restartContinuationOfRunId === source.id))) ||
                (source.status === "completed" &&
                  handoff.delivery === undefined &&
                  messages.some((row) => row.id === source.userMessageId && isCompact(row)))),
          ))),
  );
  const failedBefore: Array<RunId> = [];
  for (const source of runs.toReversed()) {
    if (source.ordinal >= run.ordinal) continue;
    if (source.status !== "failed") break;
    failedBefore.push(source.id);
  }
  const recoveryRun = runs.find((row) => row.id === run.promptRecoveryOfRunId);
  const sent = (nativeThreadId: string | null | undefined) => {
    const state = nativeContextState({
      projection: context,
      providerThread,
      run,
      nativeThreadId,
      recoveringPromptOfRunId: recoveryRun?.id,
    });
    return {
      missed: state.missedRuns.map((row) => row.id),
      untold: [...state.untoldRunIds],
      hasTurns:
        state.nativeInputRunIds.size > 0 ||
        (state.legacyInputRunIds.size > 0 &&
          !state.acceptedAttempts.some((source) => source.nativeThreadId !== undefined)),
      delivered: [...state.deliveredItemIds],
      covered: [...state.coveredItemIds],
    };
  };
  const work = { runs, providerTurns, attempts, run };
  const claimed = Array.from({ length: 50 }, (_, ordinal) => ({
    id: NodeId.make(`task:${ordinal}`),
    completionDelivery: { state: "claimed" },
  })) as unknown as ReadonlyArray<OrchestrationV2Subagent>;
  return {
    undelivered: resultsForNextTurn({ runs, subagents: claimed }).map((task) => task.id),
    handoffs: handoffs.map((row) => row.id),
    recoveryRun: recoveryRun?.userMessageId,
    previousNativeThread: runs.reduce<OrchestrationV2Run | undefined>(
      (previous, candidate) =>
        candidate.ordinal < run.ordinal &&
        candidate.providerThreadId !== null &&
        nativeThreads.has(candidate.providerThreadId) &&
        (previous === undefined || candidate.ordinal > previous.ordinal)
          ? candidate
          : previous,
      undefined,
    )?.providerThreadId,
    mediaLimited: MediaLimitRecovery.mediaLimitedSessionCandidate({
      run,
      message,
      providerThread,
      runs,
      attempts,
    })?.id,
    stranded: MediaLimitRecovery.strandedMediaLimitWorkCandidate({
      run,
      message,
      providerThread,
      runs,
      attempts,
    })?.id,
    busy: runs.some(
      (other) =>
        other.id !== run.id &&
        other.providerThreadId === providerThread.id &&
        ["preparing", "starting", "running", "waiting"].includes(other.status),
    ),
    failedBefore,
    firstTurn: !providerTurns.some((turn) => turn.providerThreadId === providerThread.id),
    turnOrdinal: Math.max(
      0,
      ...providerTurns
        .filter((turn) => turn.providerThreadId === providerThread.id)
        .map((turn) => turn.ordinal),
    ),
    rolledBackBefore: runs.findLast(
      (source) =>
        source.providerThreadId === providerThread.id &&
        source.ordinal < run.ordinal &&
        source.startedAt !== null,
    )?.status,
    sentToSession: attempts.some(
      (source) =>
        source.providerThreadId === providerThread.id && source.nativeThreadId === nativeId,
    ),
    sentToThread: attempts.some(
      (source) => source.providerThreadId === providerThread.id && source.runId !== run.id,
    ),
    hasSource: runsToRetell(run, context).length > 0,
    hasSourceHere: runsToRetell(run, context).some(
      (source) => source.providerThreadId === providerThread.id,
    ),
    usage: latestNativeContextUsage(context, providerThread),
    previousSelection: runs.findLast(
      (source) =>
        source.ordinal < run.ordinal &&
        source.status !== "rolled_back" &&
        source.startedAt !== null &&
        source.providerThreadId === providerThread.id,
    )?.modelSelection,
    startedBefore: runs.some(
      (other) => other.id !== run.id && other.ordinal < run.ordinal && other.startedAt !== null,
    ),
    accountMove: continuesAccountMove(run, runs, attempts, providerTurns),
    noteContinuation: isRestartNoteContinuation(run, runs, providerTurns, attempts),
    restartWork: pendingRestartCancelledBackgroundWork({
      ...work,
      messageIdsWithoutNotes: messageIdsWithoutNotes(messages),
    }),
    sent: sent(nativeId),
  };
};

const scenario = (seed: number, threads: number) =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const random = prng(seed);
    const chance = (share: number) => random() < share;
    const deliveries = prng(seed + 1_000);
    const pick = <A>(values: ReadonlyArray<A>) => values[Math.floor(random() * values.length)]!;
    let events = 0;
    const seen = new Map<string, number>();
    for (let n = 0; n < threads; n++) {
      const threadId = ThreadId.make(`thread:${seed}:${n}`);
      const apply = <Event extends OrchestrationV2DomainEvent>(
        type: Event["type"],
        payload: Event["payload"],
      ) =>
        store.apply({
          id: EventId.make(`event:${events++}`),
          type,
          threadId,
          occurredAt: t0,
          payload,
        } as Event);
      // Each trait is absent from most chats, so its absence is tested as often as its presence,
      // and changes once in a chat's life, so only old runs may answer a decision.
      const plain = chance(0.5);
      const trait = () => (chance(0.5) ? 0 : chance(0.3) ? 1 : random() * 0.4);
      const link = () => (plain || chance(0.5) ? 0 : random() * 0.4);
      const era = () => ({
        failed: chance(0.15) ? 0.9 : link(),
        rolledBack: link(),
        cancelled: chance(0.1) ? 0.9 : link(),
        recovers: link(),
        carries: link(),
        continues: link(),
        lostWork: chance(0.1) ? 0.8 : link(),
        legacy: trait(),
        dropped: trait(),
        compact: trait(),
        command: trait(),
        turnless: trait(),
        oldSession: trait(),
        steered: trait(),
        threadless: trait(),
      });
      const [early, late] = [era(), era()];
      const count = 2 + Math.floor(random() * 45);
      const providerThreads = Array.from({ length: 1 + Math.floor(random() * 2) }, (_, index) => {
        const nativeId = chance(0.8) ? `native:${n}:${index}` : null;
        return {
          id: ProviderThreadId.make(`provider-thread:${seed}:${n}:${index}`),
          driver: antigravity,
          providerInstanceId: instances[index]!,
          providerSessionId: null,
          appThreadId: threadId,
          ownerNodeId: null,
          nativeThreadRef:
            nativeId === null ? null : { driver: antigravity, nativeId, strength: "strong" },
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: index + 1,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          nativeMetadata:
            nativeId === null || chance(0.5) ? null : { invalidatedAcpSessionId: nativeId },
          createdAt: t0,
          updatedAt: t0,
        } satisfies OrchestrationV2ProviderThread;
      });
      const runs: Array<OrchestrationV2Run> = [];
      const turnOrdinals = new Map<string, number>();
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* apply("thread.created", {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId: ProjectId.make("project"),
            title: "Chat",
            providerInstanceId: instances[0]!,
            modelSelection: { instanceId: instances[0]!, model: "m" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: providerThreads[0]!.id,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: t0,
            updatedAt: t0,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          });
          for (const row of providerThreads) yield* apply("provider-thread.updated", row);
          const turn = (
            providerThreadId: ProviderThreadId,
            runAttemptId: RunAttemptId | null,
            nodeId: NodeId,
            dropped: number,
          ) => {
            const ordinal = (turnOrdinals.get(providerThreadId) ?? 0) + 1;
            turnOrdinals.set(providerThreadId, ordinal);
            return apply("provider-turn.updated", {
              id: ProviderTurnId.make(`turn:${providerThreadId}:${ordinal}`),
              runAttemptId,
              nodeId,
              providerThreadId,
              ordinal,
              nativeTurnRef: null,
              status: pick(["completed", "completed", "completed", "failed", "running"] as const),
              startedAt: t0,
              completedAt: null,
              ...(chance(dropped) ? { promptDropped: true } : {}),
              ...(chance(0.4)
                ? {
                    tokenUsage: {
                      usedTokens: Math.floor(random() * 1000),
                      maxTokens: 1000,
                      updatedAt: DateTime.formatIso(at(Math.floor(random() * 20))),
                    },
                  }
                : {}),
            });
          };
          if (chance(0.3))
            yield* turn(providerThreads[0]!.id, null, NodeId.make("node:background"), 0.5);
          const lastTold = pick(["none", "early", "any"] as const);
          for (let ordinal = 1; ordinal <= count; ordinal++) {
            const id = RunId.make(`run:${threadId}:${ordinal}`);
            const starting = ordinal === count;
            const shares = ordinal < count / 2 ? early : late;
            const providerThread = chance(0.8) ? providerThreads[0]! : pick(providerThreads);
            const status = starting
              ? "starting"
              : chance(shares.rolledBack)
                ? "rolled_back"
                : chance(shares.failed)
                  ? pick(["failed", "interrupted"] as const)
                  : chance(shares.cancelled)
                    ? "cancelled"
                    : chance(0.02)
                      ? pick(["queued", "running", "waiting"] as const)
                      : "completed";
            const attemptId = RunAttemptId.make(`attempt:${id}`);
            const nodeId = NodeId.make(`node:${id}`);
            const run: OrchestrationV2Run = {
              id,
              threadId,
              ordinal,
              providerInstanceId: providerThread.providerInstanceId,
              modelSelection: {
                instanceId: providerThread.providerInstanceId,
                model: pick(["m", "n"]),
              },
              providerThreadId: starting || !chance(shares.threadless) ? providerThread.id : null,
              userMessageId: MessageId.make(`message:${id}`),
              rootNodeId: nodeId,
              activeAttemptId: starting || chance(0.9) ? attemptId : null,
              status,
              requestedAt: at(ordinal),
              startedAt:
                status === "queued" || (status === "cancelled" && chance(0.5)) ? null : at(ordinal),
              completedAt: ["starting", "queued", "running", "waiting"].includes(status)
                ? null
                : at(chance(0.8) ? ordinal : Math.floor(random() * count)),
              checkpointId: null,
              contextHandoffId: null,
              ...(runs.length > 0 && chance(shares.recovers)
                ? { promptRecoveryOfRunId: pick(runs).id }
                : {}),
              ...(runs.length > 0 && chance(shares.carries)
                ? { carriesRequestOfRunId: pick(runs).id }
                : {}),
              ...(runs.length > 0 && chance(starting ? 0.4 : shares.continues)
                ? {
                    restartContinuationOfRunId: pick(runs.slice(-3)).id,
                    ...(chance(0.2) ? { accountMoveContinuation: true as const } : {}),
                  }
                : {}),
              ...((lastTold === "any" || (lastTold === "early" && ordinal < count / 3)) &&
              chance(shares.lostWork)
                ? {
                    restartCancelledBackgroundWork: [
                      { kind: "shell" as const, label: `work ${ordinal}`, id: `work:${ordinal}` },
                    ],
                  }
                : {}),
            };
            // A result of this run whose wake is one of the next few, which may have failed.
            const wake =
              deliveries() < 0.1 ? ordinal + 1 + Math.floor(deliveries() * 3) : undefined;
            if (wake !== undefined && !starting)
              Object.assign(run, {
                delegatedCompletion: {
                  disposition: deliveries() < 0.8 ? "open" : "disposed",
                  nextGeneration: 2,
                  delivery: {
                    generation: 1,
                    messageId: MessageId.make(`message:run:${threadId}:${wake}`),
                    taskIds: [NodeId.make(`task:${ordinal}`)],
                  },
                },
              } satisfies Pick<OrchestrationV2Run, "delegatedCompletion">);
            runs.push(run);
            yield* apply("run.created", run);
            yield* apply("message.updated", {
              id: run.userMessageId,
              threadId,
              runId: id,
              nodeId,
              role: "user",
              text: chance(shares.compact)
                ? pick(["/compact", " /COMPACT\n"])
                : chance(shares.command)
                  ? pick(["/review src/a.ts", "\n/apps/web:deploy", "/home/me/app.log:12 is empty"])
                  : "hello",
              attachments: [],
              streaming: false,
              createdBy: pick(["user", "agent"] as const),
              creationSource: pick(["web", "provider"] as const),
              createdAt: at(ordinal),
              updatedAt: at(ordinal),
            });
            const attempts = [
              ...(chance(shares.steered) ? [RunAttemptId.make(`attempt:${id}:first`)] : []),
              attemptId,
            ];
            for (const [index, attempt] of attempts.entries()) {
              const current = providerThread.nativeThreadRef?.nativeId ?? null;
              yield* apply("run-attempt.updated", {
                id: attempt,
                runId: id,
                attemptOrdinal: index + 1,
                rootNodeId: nodeId,
                providerInstanceId: providerThread.providerInstanceId,
                providerThreadId: providerThread.id,
                providerTurnId: null,
                reason: index > 0 ? "steering_restart" : "initial",
                status: "completed",
                startedAt: t0,
                completedAt: t0,
                ...(chance(shares.legacy) || current === null
                  ? {}
                  : { nativeThreadId: chance(shares.oldSession) ? "native:old" : current }),
              });
              if (!(starting && attempt === attemptId) && !chance(shares.turnless))
                yield* turn(
                  providerThread.id,
                  attempt,
                  chance(0.9) ? nodeId : NodeId.make("node:other"),
                  shares.dropped,
                );
            }
          }
          for (let index = 0; index < Math.floor(random() * 4); index++) {
            const providerThread = pick(providerThreads);
            yield* apply("context-handoff.updated", {
              id: ContextHandoffId.make(`handoff:${threadId}:${index}`),
              threadId,
              targetRunId: pick(runs).id,
              fromProviderThreadIds: [pick(providerThreads).id],
              toProviderThreadId: providerThread.id,
              coveredRunOrdinals: { from: 1, to: 1 + Math.floor(random() * count) },
              strategy: "full_thread_summary",
              status: "ready",
              summaryMessageId: null,
              summaryText: "",
              createdByProviderInstanceId: null,
              createdAt: t0,
              updatedAt: t0,
              ...(chance(0.5)
                ? {}
                : {
                    delivery: {
                      status: pick(["pending", "injected", "inline"]),
                      nativeThreadId: providerThread.nativeThreadRef?.nativeId ?? "native:old",
                      itemIds: [TurnItemId.make(`item:${index}`)],
                    },
                  }),
            });
          }
        }),
      );
      const runId = runs.at(-1)!.id;
      const context = yield* store.getTurnStartContext(threadId, runId);
      const stored = yield* store.getThreadRecords(threadId, [
        "runs",
        "attempts",
        "providerTurns",
        "messages",
      ]);
      const whole = decisions({ ...context, ...stored }, runId);
      assert.deepEqual(decisions(context, runId), whole, `seed ${seed} chat ${n}`);
      assert.deepEqual(wholeTurnStartHistory(context, stored), {
        runs: stored.runs,
        attempts: stored.attempts,
        providerTurns: stored.providerTurns,
      });
      for (const [name, value] of Object.entries({ ...whole, ...whole.sent })) {
        if (value !== undefined && value !== false && (!Array.isArray(value) || value.length > 0))
          seen.set(name, (seen.get(name) ?? 0) + 1);
      }
    }
    return seen;
  });

it.effect("a turn start decides the same from the runs it reads as from all of them", () =>
  Effect.gen(function* () {
    const seen = yield* scenario(1, 400);
    // A decision that never came up would pass whatever the read left out.
    for (const name of [
      "handoffs",
      "recoveryRun",
      "previousNativeThread",
      "mediaLimited",
      "stranded",
      "busy",
      "failedBefore",
      "firstTurn",
      "rolledBackBefore",
      "sentToSession",
      "usage",
      "accountMove",
      "noteContinuation",
      "restartWork",
      "undelivered",
      "missed",
      "hasTurns",
    ])
      assert.isAbove(seen.get(name) ?? 0, 0, name);
  }).pipe(
    Effect.provide(ProjectionStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory))),
  ),
);

it.effect("a turn start reads a few of a long chat's finished runs", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    yield* scenario(9, 1);
    const threadId = ThreadId.make("thread:9:0");
    const { runs: seeded } = yield* store.getThreadRecords(threadId, ["runs"]);
    const run: OrchestrationV2Run = {
      ...seeded.at(-1)!,
      status: "completed",
      promptRecoveryOfRunId: undefined,
      restartContinuationOfRunId: undefined,
      restartCancelledBackgroundWork: undefined,
    };
    yield* sql.withTransaction(
      Effect.forEach(
        Array.from({ length: 300 }, (_, index) => index + 1000),
        (ordinal) =>
          store.apply({
            id: EventId.make(`event:more:${ordinal}`),
            type: "run.created",
            threadId,
            occurredAt: t0,
            payload: {
              ...run,
              id: RunId.make(`run:more:${ordinal}`),
              ordinal,
              carriedTaskIds: [NodeId.make(`task:more:${ordinal}`)],
            },
          }),
      ),
    );
    const { runs } = yield* store.getTurnStartContext(threadId, RunId.make("run:more:1299"));
    assert.isBelow(runs.length, 60);

    // A turn carried one report, then other turns ran before the listener
    // acknowledged it. Only the other pending report should still go out.
    const fresh = NodeId.make("task:fresh");
    for (const id of [NodeId.make("task:more:1200"), fresh]) {
      yield* store.apply({
        id: EventId.make(`event:${id}`),
        type: "subagent.updated",
        threadId,
        occurredAt: t0,
        payload: {
          id,
          threadId,
          runId: run.id,
          parentNodeId: run.rootNodeId!,
          origin: "app_owned",
          createdBy: "agent",
          driver: antigravity,
          providerInstanceId: run.providerInstanceId,
          providerThreadId: null,
          childThreadId: null,
          nativeTaskRef: null,
          prompt: "Review",
          title: null,
          model: null,
          completionDelivery: { state: "pending", observedByRunId: null, withNextTurn: true },
          status: "completed",
          result: "Done",
          startedAt: t0,
          completedAt: t0,
          updatedAt: t0,
        },
      });
    }
    const context = yield* store.getTurnStartContext(threadId, RunId.make("run:more:1299"));
    assert.deepEqual(
      resultsForNextTurn(context).map((task) => task.id),
      [fresh],
    );
    assert.isBelow(context.runs.length, 60);
  }).pipe(
    Effect.provide(ProjectionStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory))),
  ),
);
