import { describe, expect, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurnTokenUsage,
  type OrchestrationV2Run,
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
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  backgroundCompactionApplyReason,
  backgroundCompactionMatches,
  invalidatesBackgroundCompaction,
  providerThreadUsageByRun,
  shouldPrepareBackgroundCompaction,
  type BackgroundCompactionSource,
  type PreparedBackgroundCompaction,
} from "./BackgroundCompaction.ts";
import * as BackgroundCompactionService from "./BackgroundCompactionService.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";

const now = DateTime.makeUnsafe(Date.parse("2026-12-10T12:00:00.000Z"));
const threadId = ThreadId.make("thread-bg");
const instanceId = ProviderInstanceId.make("claudeAgent");
const providerThreadId = ProviderThreadId.make("provider-thread-bg");
const modelSelection = { instanceId, model: "claude-haiku-4-5" };
const nodeId = NodeId.make("node-bg");

const source: BackgroundCompactionSource = {
  appThreadId: threadId,
  providerThreadId,
  providerSessionId: ProviderSessionId.make("provider-session-bg"),
  providerInstanceId: instanceId,
  sourceNativeThreadId: "native-source",
  modelSelection,
  requiresUnpinnedHead: true,
  usedTokensAtCut: 45_000,
};
const compaction: PreparedBackgroundCompaction = {
  ...source,
  prepared: {
    nativeThreadId: "native-copy",
    sourceNativeThreadId: "native-source",
    cutPoint: "cut-uuid",
    afterTokenCount: 8_000,
  },
};

const providerThread: OrchestrationV2ProviderThread = {
  id: providerThreadId,
  driver: ProviderDriverKind.make("claudeAgent"),
  providerInstanceId: instanceId,
  providerSessionId: source.providerSessionId,
  appThreadId: threadId,
  ownerNodeId: null,
  nativeThreadRef: {
    driver: ProviderDriverKind.make("claudeAgent"),
    nativeId: "native-source",
    strength: "strong",
  },
  nativeConversationHeadRef: null,
  status: "idle",
  firstRunOrdinal: 1,
  lastRunOrdinal: 2,
  handoffIds: [],
  forkedFrom: null,
  pendingBackgroundTasks: [],
  createdAt: now,
  updatedAt: now,
};

const run = (ordinal: number, overrides: Partial<OrchestrationV2Run> = {}): OrchestrationV2Run => ({
  id: RunId.make(`run-${ordinal}`),
  threadId,
  ordinal,
  providerInstanceId: instanceId,
  modelSelection,
  providerThreadId,
  userMessageId: MessageId.make(`message-${ordinal}`),
  rootNodeId: nodeId,
  activeAttemptId: RunAttemptId.make(`attempt-${ordinal}`),
  status: "completed",
  requestedAt: now,
  startedAt: now,
  completedAt: now,
  checkpointId: null,
  contextHandoffId: null,
  ...overrides,
});

const usage = (usedTokens: number, minute: number): OrchestrationV2ProviderTurnTokenUsage => ({
  usedTokens,
  maxTokens: 200_000,
  autoCompactThreshold: 67_000,
  updatedAt: `2026-12-10T12:${String(minute).padStart(2, "0")}:00.000Z`,
});

const event = (
  type: OrchestrationV2DomainEvent["type"],
  payload: unknown,
  eventThreadId = threadId,
): OrchestrationV2DomainEvent =>
  ({
    id: EventId.make(`event-${type}`),
    type,
    threadId: eventThreadId,
    occurredAt: now,
    payload,
  }) as OrchestrationV2DomainEvent;

it("counts only growth in the space left after adopting a compacted copy", () => {
  const adopted = { ...usage(56_708, 1), autoCompactThreshold: 87_000 };
  expect(shouldPrepareBackgroundCompaction(adopted)).toBe(true);
  expect(shouldPrepareBackgroundCompaction(adopted, undefined, 56_708)).toBe(false);
  expect(
    shouldPrepareBackgroundCompaction({ ...adopted, usedTokens: 56_785 }, undefined, 56_708),
  ).toBe(false);
  expect(
    shouldPrepareBackgroundCompaction({ ...adopted, usedTokens: 76_398 }, undefined, 56_708),
  ).toBe(true);
});

describe("invalidatesBackgroundCompaction", () => {
  it("drops the compaction once the session moves on", () => {
    const otherNative = {
      ...providerThread,
      nativeThreadRef: { ...providerThread.nativeThreadRef!, nativeId: "native-recovered" },
    };
    const rewound = {
      ...providerThread,
      nativeConversationHeadRef: { ...providerThread.nativeThreadRef!, nativeId: "earlier-head" },
    };
    const compactionItem = {
      id: TurnItemId.make("item-compaction"),
      threadId,
      runId: RunId.make("run-2"),
      nodeId,
      providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "running",
      title: "Compacting context",
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "compaction",
      driver: ProviderDriverKind.make("claudeAgent"),
    };
    const otherModel = { ...modelSelection, model: "claude-sonnet-4-6" };
    const moved = [
      // Rollback, lost-session recovery, or a fresh session after a failed fork.
      event("provider-thread.updated", otherNative),
      // Rollback to an earlier turn pins the head.
      event("provider-thread.updated", rewound),
      // A /compact Claude ran itself, or one a user sent while the copy was prepared.
      event("turn-item.updated", compactionItem),
      event("run.created", run(3, { modelSelection: otherModel })),
      event(
        "run.created",
        run(3, { providerThreadId: ProviderThreadId.make("provider-thread-codex") }),
      ),
      event("thread.model-selection-updated", { modelSelection: otherModel }),
      event("thread.provider-switched", {}),
      event("thread.archived", {}),
      event("thread.deleted", {}),
      // Force stop or an idle release ends the session the copy was made on.
      event("provider-session.detached", {
        providerSessionId: source.providerSessionId,
        detachedAt: now,
      }),
      event("provider-session.updated", { id: source.providerSessionId, status: "stopped" }),
      event("provider-session.updated", { id: source.providerSessionId, status: "error" }),
      // Stop or Force stop, which can keep the session alive for a queued follow-up.
      event("run.updated", run(2, { status: "interrupted" })),
      // An undone message, which the copy still holds.
      event("run.updated", run(2, { status: "rolled_back" })),
    ];
    for (const movedOn of moved) {
      expect(invalidatesBackgroundCompaction(source, movedOn), movedOn.type).toBe(true);
      if (
        movedOn.type === "provider-session.detached" ||
        movedOn.type === "provider-session.updated"
      ) {
        const start = { appThreadId: threadId, providerThreadId };
        expect(invalidatesBackgroundCompaction(start, movedOn)).toBe(true);
        const other = { ...movedOn, threadId: ThreadId.make("other-thread") };
        expect(invalidatesBackgroundCompaction(start, other)).toBe(false);
        expect(invalidatesBackgroundCompaction(source, other)).toBe(false);
      }
    }
    const unchanged = [
      event("provider-thread.updated", { ...providerThread, status: "active" }),
      // A queued message on the same session and selection only adds to the tail.
      event("run.created", run(3)),
      event("thread.model-selection-updated", { modelSelection }),
      event("turn-item.updated", {
        ...compactionItem,
        providerThreadId: ProviderThreadId.make("other"),
      }),
      event("thread.archived", {}, ThreadId.make("other-thread")),
      event("provider-session.detached", {
        providerSessionId: ProviderSessionId.make("other-session"),
        detachedAt: now,
      }),
      event("provider-session.updated", { id: source.providerSessionId, status: "running" }),
      event("run.updated", run(2, { status: "completed" })),
      event(
        "run.updated",
        run(2, { status: "interrupted", providerThreadId: ProviderThreadId.make("other") }),
      ),
    ];
    for (const kept of unchanged) {
      expect(invalidatesBackgroundCompaction(source, kept), kept.type).toBe(false);
    }
  });
});

describe("backgroundCompactionMatches", () => {
  it("needs the same native session, no pinned head, and the same selection", () => {
    const current = { providerThread, run: run(3) };
    expect(backgroundCompactionMatches(source, current)).toBe(true);
    expect(
      backgroundCompactionMatches(source, {
        ...current,
        run: run(3, { modelSelection: { ...modelSelection, model: "claude-sonnet-4-6" } }),
      }),
    ).toBe(false);
    expect(
      backgroundCompactionMatches(source, {
        ...current,
        providerThread: {
          ...providerThread,
          nativeConversationHeadRef: { ...providerThread.nativeThreadRef!, nativeId: "head" },
        },
      }),
    ).toBe(false);
    expect(
      backgroundCompactionMatches(source, {
        ...current,
        providerThread: {
          ...providerThread,
          nativeThreadRef: { ...providerThread.nativeThreadRef!, nativeId: "native-copy" },
        },
      }),
    ).toBe(false);
  });
});

describe("backgroundCompactionApplyReason", () => {
  it("applies to a compaction run, and to another run only at the live session's point", () => {
    const growing = [usage(40_000, 1), usage(50_000, 2)];
    // The old forecast (60k + 10k growth) passed 67k a turn early; the session had not.
    const forecast = [usage(50_000, 1), usage(60_000, 2)];
    const reached = [usage(57_000, 1), usage(67_000, 2)];
    const withoutPoint = reached.map(({ autoCompactThreshold: _point, ...rest }) => rest);
    const reason = (
      message: "normal" | "compaction" | "other_slash",
      usageByRun: typeof growing,
      sessionThreshold?: number,
    ) => backgroundCompactionApplyReason({ compaction, message, usageByRun, sessionThreshold });

    expect(reason("compaction", growing)).toBe("compaction_command");
    expect(reason("normal", growing, 67_000)).toBeNull();
    expect(reason("normal", forecast, 67_000)).toBeNull();
    expect(reason("normal", reached, 67_000)).toBe("compaction_due");
    expect(reason("normal", [usage(66_999, 2)], 67_000)).toBeNull();
    expect(reason("other_slash", reached, 67_000)).toBeNull();
    // A stored point can be another process's or setting's; only the live one moves a turn.
    expect(reason("normal", reached)).toBeNull();
    expect(reason("normal", reached, 87_000)).toBeNull();
    expect(reason("normal", withoutPoint)).toBeNull();
    expect(reason("compaction", withoutPoint)).toBeNull();
    expect(reason("normal", withoutPoint, 67_000)).toBe("compaction_due");
  });

  // Claude with the 512K window: Claude reports its trigger below the window, and the
  // background copy starts at 65% of it while a turn works.
  it("follows a long session: prepares while a turn works, waits through idle, switches at the live point", () => {
    const window = 512_000;
    const point = 479_000;
    const at = (usedTokens: number, minute: number) => ({
      ...usage(usedTokens, minute % 60),
      maxTokens: window,
      autoCompactThreshold: point,
    });
    // Thirty-six turns that each add 9-15k, from 69k to 489k.
    const runs: Array<number> = [];
    for (let turn = 0, used = 60_000; turn < 36; turn++) {
      used += 9_000 + ((turn * 5) % 7) * 1_000;
      runs.push(used);
    }
    const firstPrepare = runs.findIndex((used) => shouldPrepareBackgroundCompaction(at(used, 0)));
    expect(runs[firstPrepare]).toBeGreaterThanOrEqual(0.65 * point);
    expect(firstPrepare).toBeGreaterThan(0);
    expect(shouldPrepareBackgroundCompaction(at(runs[firstPrepare - 1]!, 0))).toBe(false);
    // The usage of the turn that started it is the cut; late tool and user rows go to the tail.
    const tokensAtCut = runs[firstPrepare]!;
    const copy: PreparedBackgroundCompaction = {
      ...compaction,
      usedTokensAtCut: tokensAtCut,
      prepared: { ...compaction.prepared, afterTokenCount: 41_000, tokensAtCut },
    };
    const outcomes = runs.map((_, index) =>
      index <= firstPrepare
        ? "running"
        : backgroundCompactionApplyReason({
            compaction: copy,
            message: "normal",
            usageByRun: runs.slice(0, index).map((used, minute) => at(used, minute)),
            sessionThreshold: point,
          }),
    );
    const switched = outcomes.indexOf("compaction_due");
    expect(switched).toBeGreaterThan(firstPrepare);
    // Every turn start between the prepare and the point keeps the copy for later.
    expect(outcomes.slice(firstPrepare + 1, switched).every((outcome) => outcome === null)).toBe(
      true,
    );
    // The turn that switches follows the first measured context at or past the point. The old
    // forecast (last usage plus its growth) switched a turn earlier, 10k under the point.
    expect(runs[switched - 1]).toBeGreaterThanOrEqual(point);
    expect(runs[switched - 2]).toBeLessThan(point);
    const forecast = runs.findIndex(
      (_, index) => index > firstPrepare && runs[index - 1]! * 2 - runs[index - 2]! >= point,
    );
    expect(forecast).toBe(switched - 1);
    expect(outcomes[forecast]).toBeNull();
    // The switch keeps all the work since the cut next to the summary, below the point.
    expect(41_000 + runs[switched - 1]! - tokensAtCut).toBeLessThan(point);
    // A copy kept while Claude restarted with an unknown or another point does not switch.
    const kept = runs.slice(0, switched).map((used, minute) => at(used, minute));
    const keptReason = (sessionThreshold?: number) =>
      backgroundCompactionApplyReason({
        compaction: copy,
        message: "normal",
        usageByRun: kept,
        sessionThreshold,
      });
    expect(keptReason()).toBeNull();
    expect(keptReason(window - 13_000)).toBeNull();
    expect(keptReason(point)).toBe("compaction_due");
    // Once the copy plus everything since the cut no longer fits, Claude compacts as before.
    expect(
      backgroundCompactionApplyReason({
        compaction: { ...copy, prepared: { ...copy.prepared, afterTokenCount: 330_000 } },
        message: "normal",
        usageByRun: kept,
        sessionThreshold: point,
      }),
    ).toBe("does_not_fit");
  });

  it("counts the whole tail from the cut, including tool calls already in flight", () => {
    const reason = (afterTokenCount: number, tokensAtCut = compaction.usedTokensAtCut) =>
      backgroundCompactionApplyReason({
        compaction: {
          ...compaction,
          prepared: { ...compaction.prepared, afterTokenCount, tokensAtCut },
        },
        message: "compaction",
        usageByRun: [usage(60_000, 2)],
      });
    expect(reason(8_000)).toBe("compaction_command");
    expect(reason(55_000)).toBe("does_not_fit");
    expect(reason(8_000, 1_000)).toBe("does_not_fit");
  });
});

describe("providerThreadUsageByRun", () => {
  it("takes each earlier run's last usage on the provider thread", () => {
    const turn = (
      id: string,
      attempt: string,
      tokenUsage: OrchestrationV2ProviderTurnTokenUsage,
      onThread = providerThreadId,
    ) => ({
      id: ProviderTurnId.make(id),
      providerThreadId: onThread,
      nodeId,
      runAttemptId: RunAttemptId.make(attempt),
      nativeTurnRef: null,
      ordinal: 1,
      status: "completed" as const,
      startedAt: now,
      completedAt: now,
      tokenUsage,
    });
    const runs = [run(1), run(2), run(3, { status: "starting" })];
    const attempts = runs.map((source) => ({
      id: source.activeAttemptId!,
      runId: source.id,
    })) as never;
    expect(
      providerThreadUsageByRun(
        {
          runs,
          attempts,
          providerTurns: [
            turn("t1", "attempt-1", usage(30_000, 1)),
            turn("t2a", "attempt-2", usage(40_000, 2)),
            turn("t2b", "attempt-2", usage(45_000, 3)),
            turn("other", "attempt-2", usage(1_000, 4), ProviderThreadId.make("other")),
            turn("t3", "attempt-3", usage(46_000, 5)),
          ],
          turnItems: [],
        },
        providerThreadId,
        3,
      ).map((entry) => entry.usedTokens),
    ).toEqual([30_000, 45_000]);

    // 40k, 80k rolled back, 50k: the line of history grew by 10k.
    const history = [run(1), run(2, { status: "rolled_back" }), run(3), run(4)];
    const historyAttempts = history.map((source) => ({
      id: source.activeAttemptId!,
      runId: source.id,
    })) as never;
    const historyTurns = [
      turn("h1", "attempt-1", usage(40_000, 1)),
      turn("h2", "attempt-2", usage(80_000, 2)),
      turn("h3", "attempt-3", usage(50_000, 3)),
    ];
    const used = (turnItems: never) =>
      providerThreadUsageByRun(
        { runs: history, attempts: historyAttempts, providerTurns: historyTurns, turnItems },
        providerThreadId,
        4,
      ).map((entry) => entry.usedTokens);
    expect(used([] as never)).toEqual([40_000, 50_000]);
    // A compaction in run 3 starts the count over there.
    expect(
      used([
        { type: "compaction", status: "completed", runId: RunId.make("run-3"), providerThreadId },
      ] as never),
    ).toEqual([50_000]);
    // A stopped /compact, or one on a rolled-back run, compacted nothing.
    expect(
      used([
        { type: "compaction", status: "cancelled", runId: RunId.make("run-3"), providerThreadId },
        { type: "compaction", status: "completed", runId: RunId.make("run-2"), providerThreadId },
      ] as never),
    ).toEqual([40_000, 50_000]);
  });
});

describe("BackgroundCompactions", () => {
  const start = { appThreadId: threadId, providerThreadId };
  it.effect("never revives a compaction dropped while it was being prepared", () =>
    Effect.gen(function* () {
      const compactions = yield* BackgroundCompactionService.BackgroundCompactions;
      // Dropped before its first read: the prepare cannot begin.
      expect(yield* compactions.reserve(start)).toBe(true);
      expect(yield* compactions.reserve({ ...start })).toBe(false);
      yield* compactions.dropWhere((candidate) =>
        invalidatesBackgroundCompaction(
          candidate,
          event("provider-thread.updated", providerThread),
        ),
      );
      expect(yield* compactions.begin(start, source)).toBe(false);

      expect(yield* compactions.reserve(start)).toBe(true);
      expect(yield* compactions.begin(start, source)).toBe(true);
      yield* compactions.dropWhere((candidate) => candidate.providerThreadId === providerThreadId);
      expect(yield* compactions.finish(source, compaction.prepared, {})).toBe(false);
      expect(yield* compactions.has(providerThreadId)).toBe(false);

      // The native extension can release its own summary on a model change.
      expect(yield* compactions.reserve(start)).toBe(true);
      expect(yield* compactions.begin(start, source)).toBe(true);
      yield* compactions.finish(source, { ...compaction.prepared, isInstalled: () => false }, {});
      expect(yield* compactions.has(providerThreadId)).toBe(false);
      expect(yield* compactions.reserve(start)).toBe(true);
    }).pipe(Effect.provide(BackgroundCompactionService.layer)),
  );

  it.effect("leaves only a delegate's own pending or installed copy for an idle follow-up", () =>
    Effect.gen(function* () {
      const copies = yield* BackgroundCompactionService.BackgroundCompactions;
      const keep = copies.forFollowUp(source.providerSessionId, providerThread.id);
      yield* copies.reserve(start);
      yield* copies.begin(start, source);
      expect(yield* keep).toBe(true);
      yield* copies.finish(source, compaction.prepared, {});
      expect(yield* keep).toBe(true);
      expect(yield* copies.forFollowUp(ProviderSessionId.make("other"), providerThread.id)).toBe(
        false,
      );
      expect(yield* copies.forFollowUp(source.providerSessionId, null)).toBe(false);
      yield* copies.dropWhere(() => true);
      expect(yield* keep).toBe(false);
      yield* copies.reserve(start);
      yield* copies.begin(start, source);
      let installed = true;
      yield* copies.finish(source, { ...compaction.prepared, isInstalled: () => installed }, {});
      expect(yield* keep).toBe(true);
      installed = false;
      expect(yield* keep).toBe(false);
      expect(yield* copies.reserve(start)).toBe(true);
    }).pipe(Effect.provide(BackgroundCompactionService.layer)),
  );

  it.effect("never commits a compaction dropped while it was being applied", () =>
    Effect.gen(function* () {
      const compactions = yield* BackgroundCompactionService.BackgroundCompactions;
      const ready = () =>
        Effect.gen(function* () {
          expect(yield* compactions.reserve(start)).toBe(true);
          expect(yield* compactions.begin(start, source)).toBe(true);
          expect(yield* compactions.finish(source, compaction.prepared, {})).toBe(true);
          return (yield* compactions.ready(providerThreadId))!;
        });
      const kept = yield* ready();
      expect(yield* compactions.take(kept)).toBe(true);
      // Still held, so no second copy is prepared beside it.
      expect(yield* compactions.has(providerThreadId)).toBe(true);
      expect(yield* compactions.release(kept)).toBe(true);

      // Turning the flag off and on again while it applies still drops it.
      const invalidated = yield* ready();
      expect(yield* compactions.take(invalidated)).toBe(true);
      yield* compactions.dropWhere(() => true);
      expect(yield* compactions.reserve(start)).toBe(true);
      expect(yield* compactions.release(invalidated)).toBe(false);
    }).pipe(Effect.provide(BackgroundCompactionService.layer)),
  );
});

describe("BackgroundCompactionService", () => {
  it.effect("prepares with the turn's selection for a run left on the default effort", () =>
    Effect.gen(function* () {
      // The run records no effort; the turn started with the harness default filled in.
      const turnSelection = { ...modelSelection, options: [{ id: "effort", value: "xhigh" }] };
      const running = run(2, { status: "running" });
      const asked = yield* Deferred.make<ModelSelection>();
      const service = yield* BackgroundCompactionService.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            BackgroundCompactionService.layer,
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadRecords: () =>
                Effect.succeed({ runs: [running], providerThreads: [providerThread] } as never),
            }),
            Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
              get: () =>
                Effect.succeed(
                  Option.some({
                    prepareCompaction: (input: { readonly modelSelection: ModelSelection }) =>
                      Effect.as(Deferred.succeed(asked, input.modelSelection), null),
                  } as never),
                ),
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              resolveTurnModelSelection: (selection) =>
                Effect.succeed(selection === running.modelSelection ? turnSelection : selection),
            }),
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.succeed({ backgroundCompactionEnabled: true } as never),
              streamChanges: Stream.never,
            }),
          ),
        ),
      );
      yield* service.start(
        Stream.concat(
          Stream.make({
            ...event("provider-turn.updated", {
              id: ProviderTurnId.make("provider-turn-bg"),
              providerThreadId,
              runAttemptId: running.activeAttemptId,
              status: "running",
              tokenUsage: usage(60_000, 1),
            }),
            runId: running.id,
          } as OrchestrationV2DomainEvent),
          Stream.never,
        ),
      );
      expect(yield* Deferred.await(asked)).toEqual(turnSelection);
    }).pipe(Effect.scoped),
  );
});
