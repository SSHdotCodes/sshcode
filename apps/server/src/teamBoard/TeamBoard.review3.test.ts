// Review regressions for t3/push-board-rework (board-review-3) at 17e72e1197.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  DispatchModeLimit,
  type DispatchModeLimitValue,
} from "../orchestration-v2/DispatchModeLimit.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as Git from "../vcs/GitVcsDriver.ts";
import * as TeamBoardGitTestkit from "./TeamBoardGit.testkit.ts";
import * as TeamBoardTestkit from "./TeamBoard.testkit.ts";
import * as TeamBoard from "./TeamBoard.ts";
import * as TeamBoardRuntime from "./TeamBoardRuntime.ts";
import { RECEIPT_BYTES, type BoardMember, type BoardTeam } from "./model.ts";

const fixture = ServerConfig.layerTest(process.cwd(), { prefix: "team-board-review3-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);
const plain = TeamBoard.layer.pipe(Layer.provideMerge(fixture));
const leadId = ThreadId.make("review3-lead");
const member = (name: string): BoardMember & { readonly runId: RunId } => ({
  name,
  threadId: ThreadId.make(`review3-chat-${name}`),
  taskId: NodeId.make(`review3-task-${name}`),
  runId: RunId.make(`review3-run-${name}`),
  cwd: `/fixture/${name}`,
  worktree: true,
});
const sol = member("Sol");
const neon = member("Neon");
const opus = member("Opus");
const team: BoardTeam = { leadId, repo: "review3-repo", members: [sol, neon, opus] };

it.effect("does not permanently lose earlier fragments when a concurrent board read aborts", () =>
  Effect.gen(function* () {
    const board = yield* TeamBoard.TeamBoard;
    yield* board.updateTeam({ leadId, repo: team.repo, members: [sol, neon] });
    // A post large enough to split across multiple 500-byte fragments so
    // Call 1 cannot fit all parts inside RECEIPT_BYTES (1,200 bytes). Agent
    // posts are clipped to 480 characters, so the long one is the owner's.
    const firstChunk = `PART_ONE_MARKER ${"a".repeat(650)}`;
    const secondChunk = `PART_TWO_MARKER ${"b".repeat(650)}`;
    const tailChunk = `TAIL_MARKER ${"c".repeat(250)}`;
    const text = `${firstChunk} ${secondChunk} ${tailChunk}`;
    yield* board.postUser({ threadId: leadId, text });

    const received = new Map<number, string>();
    for (const accepted of [
      [false, false],
      [false, true],
      [true, false],
    ]) {
      const settlements: TeamBoard.BoardReadSettlement[] = [];
      const calls = [
        yield* board.access(neon.threadId, {}, (settle) => settlements.push(settle)),
        yield* board.access(neon.threadId, {}, (settle) => settlements.push(settle)),
      ];
      // Complete the second response before the first, then try the opposite
      // success/abort pair on the following page.
      for (const index of [1, 0]) {
        const written = accepted[index]!;
        if (written) for (const part of calls[index]!.posts) received.set(part.part!, part.text);
        yield* settlements[index]?.(written) ?? Effect.void;
      }
    }
    for (let i = 0; i < 5; i++) {
      const page = yield* board.access(neon.threadId, {});
      for (const part of page.posts) received.set(part.part!, part.text);
      if (page.more === undefined) break;
    }
    expect(
      [...received.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, part]) => part)
        .join(""),
    ).toBe(text);
  }).pipe(Effect.provide(plain)),
);

it.effect("a long post arrives in parts while a subagent waits for another", () =>
  Effect.gen(function* () {
    const board = yield* TeamBoard.TeamBoard;
    yield* board.updateTeam({ leadId, repo: team.repo, members: [sol, neon, opus] });
    yield* board.access(neon.threadId, { wait: { on: sol.name } });
    yield* board.postUser({ threadId: leadId, text: `PIN ${"p".repeat(380)}`, decision: true });
    const text = `START ${"word ".repeat(300)}END`;
    yield* board.postUser({ threadId: leadId, text });
    yield* board.postUser({ threadId: leadId, text: "A short one behind it" });
    for (const reader of [leadId, sol.threadId]) {
      const parts: string[] = [];
      let short = 0;
      for (let i = 0; i < 12; i++) {
        const page = yield* board.access(reader, {});
        expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(RECEIPT_BYTES);
        for (const post of page.posts) {
          if (post.text === "A short one behind it") short++;
          else if (post.part !== undefined) parts.push(post.text);
        }
      }
      expect({ reader, text: parts.join(""), short }).toEqual({ reader, text, short: 1 });
      const last = yield* board.access(reader, {});
      expect(last.more).toBeUndefined();
      expect(last.posts.map(({ pinned }) => pinned)).toEqual([true]);
      expect(last.notice).toContain("Neon → Sol");
    }
  }).pipe(
    Effect.provide(
      TeamBoard.layer.pipe(
        Layer.provideMerge(
          Layer.merge(fixture, ServerSettings.layerTest({ teamBoardHandOffs: true })),
        ),
      ),
    ),
  ),
);

it.effect(
  "preserves dependency merge order in a live merge plan when the prerequisite holder died across restart",
  () =>
    Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const board = yield* TeamBoard.TeamBoard;
        yield* board.updateTeam(team);
        yield* board.access(neon.threadId, { wait: { on: sol.name } });
        yield* board.access(neon.threadId, {
          post: { kind: "done", text: "Second branch", commit: "abcdef2" },
        });
        yield* board.access(sol.threadId, {
          post: { kind: "done", text: "First branch", commit: "abcdef1" },
        });
      }).pipe(Effect.provide(TeamBoard.layer));

      // Server restarts: Sol died while live (so Sol is in ledger.open.members
      // but absent from ended/participants). Neon and Opus remain live.
      yield* Effect.gen(function* () {
        const board = yield* TeamBoard.TeamBoard;
        const observedOrder: string[] = [];
        board.registerMergeCheck((_thread, _repo, steps) =>
          Effect.sync(() => {
            observedOrder.push(...steps.map(({ commit }) => commit));
            return {
              target: "main",
              steps: steps.map(() => ({ conflicts: new Set<string>() })),
            };
          }),
        );
        yield* board.updateTeam({ ...team, members: [neon, opus] });
        const plan = yield* board.access(leadId, { plan: true });
        expect(observedOrder).toEqual(["abcdef1", "abcdef2"]);
        expect(plan.notice).toContain("1. Sol abcdef1");
        expect(plan.notice).toContain("2. Neon abcdef2");
      }).pipe(Effect.provide(TeamBoard.layer));
    }).pipe(
      Effect.provide(Layer.merge(fixture, ServerSettings.layerTest({ teamBoardHandOffs: true }))),
    ),
);

const runtimeHarness = (options: {
  readonly independent?: boolean;
  readonly onSend: (input: {
    readonly threadId: ThreadId;
    readonly mode: string;
    readonly text: string;
    readonly commandId: string;
    readonly messageId: string;
    readonly limit: DispatchModeLimitValue | undefined;
  }) => Effect.Effect<boolean>;
  readonly isDeleted?: (id: ThreadId) => boolean;
  readonly threadModes?: Readonly<
    Record<
      string,
      {
        readonly runtimeMode: "full-access" | "approval-required";
        readonly interactionMode: "default" | "plan";
      }
    >
  >;
}) =>
  Effect.gen(function* () {
    const board = yield* TeamBoard.TeamBoard;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const timestamp = yield* DateTime.now;
    const projectId = ProjectId.make("review3-project");
    const instanceId = ProviderInstanceId.make("codex");
    const modelSelection = { instanceId, model: "fixture" };
    const base = "a".repeat(40);
    const startRuntime = Layer.build(
      TeamBoardRuntime.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(TeamBoard.TeamBoard, board),
            Layer.succeed(ProjectionStore.ProjectionStoreV2, {
              ...projections,
              getThreadShell: (id) =>
                projections
                  .getThreadShell(id)
                  .pipe(
                    Effect.map((shell) =>
                      shell !== null && options.isDeleted?.(id)
                        ? { ...shell, deletedAt: timestamp }
                        : shell,
                    ),
                  ),
            }),
            Layer.mock(ProjectStore.ProjectStoreV2)({
              get: () =>
                Effect.succeed(
                  Option.some({
                    projectId,
                    title: "Fixture project",
                    workspaceRoot: "/lab/root",
                    defaultModelSelection: null,
                    defaultThreadEnvMode: null,
                    autoPull: false,
                    faviconPath: null,
                    projectIcon: null,
                    scripts: [],
                    createdAt: DateTime.formatIso(timestamp),
                    updatedAt: DateTime.formatIso(timestamp),
                    deletedAt: null,
                  }),
                ),
            }),
            Layer.mock(EventSink.EventSinkV2)({
              latestSequence: () => Effect.succeed(0),
              stream: () => Stream.empty,
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              sendToThread: ({ text, threadId, mode, commandId, messageId }) =>
                Effect.gen(function* () {
                  const limit = yield* DispatchModeLimit;
                  const ok = yield* options.onSend({
                    threadId,
                    mode,
                    text,
                    limit,
                    commandId,
                    messageId,
                  });
                  if (ok) return undefined as never;
                  return yield* new ThreadManagement.ThreadManagementNoSteerableRunError({
                    threadId,
                    mode: "steer",
                  });
                }),
            }),
            TeamBoardGitTestkit.layerLabCheckouts,
            Layer.mock(Git.GitVcsDriver)({
              execute: ({ args }) =>
                Effect.succeed({
                  stdout: args.includes("--git-common-dir") ? "/lab/.git\n" : `${base}\n`,
                  stderr: "",
                  exitCode: ChildProcessSpawner.ExitCode(0),
                  stdoutTruncated: false,
                  stderrTruncated: false,
                }),
            }),
          ),
        ),
      ),
    );
    const create = (threadId: ThreadId, child: boolean) => {
      const modes = options.threadModes?.[threadId] ?? {
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
      };
      return projections.apply({
        id: EventId.make(`created-${threadId}`),
        type: "thread.created",
        threadId,
        occurredAt: timestamp,
        payload: {
          id: threadId,
          projectId,
          title: threadId,
          providerInstanceId: instanceId,
          modelSelection,
          runtimeMode: modes.runtimeMode,
          interactionMode: modes.interactionMode,
          branch: child ? `fixture-${threadId}` : null,
          worktreePath: child ? `/lab/${threadId}` : null,
          activeProviderThreadId: null,
          lineage: {
            parentThreadId: child ? leadId : null,
            ...(child && !options.independent ? { teamBoard: true } : {}),
            relationshipToParent: child ? "subagent" : null,
            rootThreadId: leadId,
          },
          forkedFrom: child ? { type: "node", nodeId: NodeId.make(`task-${threadId}`) } : null,
          createdBy: "user",
          creationSource: "web",
          createdAt: timestamp,
          updatedAt: timestamp,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
    };
    const subagentPayload = (threadId: ThreadId, status: "running" | "completed") => ({
      id: NodeId.make(`task-${threadId}`),
      threadId: leadId,
      childThreadId: threadId,
      runId: null,
      parentNodeId: NodeId.make("parent-node"),
      origin: "app_owned" as const,
      createdBy: "user" as const,
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: instanceId,
      providerThreadId: null,
      nativeTaskRef: null,
      prompt: "Fixture task",
      title: threadId,
      model: "fixture",
      status,
      result: null,
      startedAt: timestamp,
      completedAt: status === "completed" ? timestamp : null,
      updatedAt: timestamp,
    });
    const runPayload = (
      threadId: ThreadId,
      status: "starting" | "running" | "waiting" | "completed" | "interrupted",
      runId = RunId.make(`run-${threadId}`),
      ordinal = 1,
    ) => ({
      id: runId,
      threadId,
      ordinal,
      providerInstanceId: instanceId,
      modelSelection,
      providerThreadId: null,
      userMessageId: MessageId.make(`input-${runId}`),
      rootNodeId: null,
      activeAttemptId: null,
      status,
      requestedAt: timestamp,
      startedAt: timestamp,
      completedAt: status === "completed" || status === "interrupted" ? timestamp : null,
      checkpointId: null,
      contextHandoffId: null,
    });
    return { board, projections, timestamp, startRuntime, create, subagentPayload, runPayload };
  });

it.effect("keeps legacy worktrees independent on startup and when their providers reconnect", () =>
  Effect.gen(function* () {
    const { board, projections, timestamp, startRuntime, create, subagentPayload, runPayload } =
      yield* runtimeHarness({
        independent: true,
        onSend: () => Effect.die("Unexpected board delivery"),
      });
    yield* create(leadId, false);
    const ids = [ThreadId.make("blind-a"), ThreadId.make("blind-b")];
    for (const id of ids) {
      yield* create(id, true);
      yield* projections.apply({
        id: EventId.make(`sub-${id}`),
        type: "subagent.updated",
        threadId: leadId,
        occurredAt: timestamp,
        payload: subagentPayload(id, "running"),
      });
      const run = runPayload(id, "running");
      yield* projections.apply({
        id: EventId.make(`start-${id}`),
        type: "run.created",
        threadId: id,
        runId: run.id,
        occurredAt: timestamp,
        payload: run,
      });
    }
    yield* startRuntime;
    for (const id of ids) yield* board.prepareChild(leadId, id);
    expect(board.activeTeams()).toHaveLength(0);
    for (const id of [leadId, ...ids]) {
      expect(board.toolListed(id)).toBe(false);
      expect(board.reserveNotices(id)).toBeUndefined();
    }
  }).pipe(
    Effect.provide(
      Layer.mergeAll(TeamBoardTestkit.layerProjections, TeamBoard.layer).pipe(
        Layer.provide(ServerSettings.layerTest({ teamBoardHandOffs: true })),
        Layer.provideMerge(fixture),
      ),
    ),
  ),
);

it.effect(
  "re-admits the sole surviving sibling on an already-open board across restart continuation",
  () =>
    Effect.gen(function* () {
      const first = ThreadId.make("first");
      const second = ThreadId.make("second");

      // Epoch 1: both siblings join the open board, first posts a directed note
      // to second and finishes cleanly, leaving second as the sole live member.
      yield* Effect.gen(function* () {
        const { board, projections, timestamp, startRuntime, create, subagentPayload, runPayload } =
          yield* runtimeHarness({ onSend: () => Effect.succeed(false) });
        yield* create(leadId, false);
        for (const id of [first, second]) {
          yield* create(id, true);
          yield* projections.apply({
            id: EventId.make(`sub-${id}`),
            type: "subagent.updated",
            threadId: leadId,
            occurredAt: timestamp,
            payload: subagentPayload(id, "running"),
          });
          yield* projections.apply({
            id: EventId.make(`run-${id}`),
            type: "run.created",
            threadId: id,
            runId: RunId.make(`run-${id}`),
            occurredAt: timestamp,
            payload: runPayload(id, "running"),
          });
        }
        yield* startRuntime;
        for (const id of [first, second]) yield* board.prepareChild(leadId, id);
        yield* board.access(first, {
          post: { kind: "question", to: "second", text: "Carry me into continuation" },
        });
        yield* board.endRun({ threadId: first, runId: RunId.make(`run-${first}`) });
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(TeamBoardTestkit.layerProjections, TeamBoard.layer)),
      );

      // Epoch 2 (server restart): first is already completed; second's run was
      // interrupted and awaits continuation. restore puts second in pendingMembers.
      // Then continuation run R2 starts and calls prepareChild(leadId, second).
      yield* Effect.gen(function* () {
        const { board, projections, timestamp, startRuntime, create, subagentPayload, runPayload } =
          yield* runtimeHarness({ onSend: () => Effect.succeed(false) });
        yield* create(leadId, false);
        yield* create(first, true);
        yield* create(second, true);
        yield* projections.apply({
          id: EventId.make("r2-sub-first"),
          type: "subagent.updated",
          threadId: leadId,
          occurredAt: timestamp,
          payload: subagentPayload(first, "completed"),
        });
        yield* projections.apply({
          id: EventId.make("r2-sub-second"),
          type: "subagent.updated",
          threadId: leadId,
          occurredAt: timestamp,
          payload: subagentPayload(second, "running"),
        });
        yield* projections.apply({
          id: EventId.make("r2-int-second"),
          type: "run.created",
          threadId: second,
          runId: RunId.make(`run-${second}`),
          occurredAt: timestamp,
          payload: runPayload(second, "interrupted"),
        });
        yield* startRuntime;

        const continuedRun = RunId.make("run-second-continuation");
        yield* projections.apply({
          id: EventId.make("r2-cont-second"),
          type: "run.created",
          threadId: second,
          runId: continuedRun,
          occurredAt: timestamp,
          payload: runPayload(second, "starting", continuedRun, 2),
        });
        yield* board.prepareChild(leadId, second);

        expect(board.available(second)).toBe(true);
        const owed = board.reserveNotices(second, continuedRun);
        expect(owed?.text ?? "").toContain("Carry me into continuation");
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(TeamBoardTestkit.layerProjections, TeamBoard.layer)),
      );
    }).pipe(
      Effect.provide(Layer.merge(fixture, ServerSettings.layerTest({ teamBoardHandOffs: true }))),
    ),
);

it.effect(
  "does not bypass DispatchModeLimit on an idle wait wake after the lower-privilege holder is deleted",
  () =>
    Effect.gen(function* () {
      const first = ThreadId.make("first");
      const second = ThreadId.make("second");
      let firstDeleted = false;
      const queuedWakes: Array<{
        readonly text: string;
        readonly limit: DispatchModeLimitValue | undefined;
      }> = [];
      const { board, projections, timestamp, startRuntime, create, subagentPayload, runPayload } =
        yield* runtimeHarness({
          isDeleted: (id) => firstDeleted && id === first,
          threadModes: {
            first: { runtimeMode: "approval-required", interactionMode: "plan" },
            second: { runtimeMode: "full-access", interactionMode: "default" },
          },
          onSend: ({ threadId, mode, text, limit }) =>
            Effect.sync(() => {
              if (threadId === second && mode === "queue") {
                queuedWakes.push({ text, limit });
                return limit === undefined;
              }
              return false;
            }),
        });
      yield* create(leadId, false);
      for (const id of [first, second]) {
        yield* create(id, true);
        yield* projections.apply({
          id: EventId.make(`mode-sub-${id}`),
          type: "subagent.updated",
          threadId: leadId,
          occurredAt: timestamp,
          payload: subagentPayload(id, "running"),
        });
        yield* projections.apply({
          id: EventId.make(`mode-run-${id}`),
          type: "run.created",
          threadId: id,
          runId: RunId.make(`run-${id}`),
          occurredAt: timestamp,
          payload: runPayload(id, "running"),
        });
      }
      yield* startRuntime;
      for (const id of [first, second]) yield* board.prepareChild(leadId, id);

      yield* board.access(second, { wait: { on: "first" } });
      yield* projections.apply({
        id: EventId.make("mode-idle-second"),
        type: "run.updated",
        threadId: second,
        runId: RunId.make(`run-${second}`),
        occurredAt: timestamp,
        payload: runPayload(second, "completed"),
      });
      yield* board.endRun({ threadId: second, runId: RunId.make(`run-${second}`) });

      // Lower-privilege holder finishes while deleted, or is deleted before retry:
      // idle wake must not drop DispatchModeLimit to undefined and launch a full-access turn.
      firstDeleted = true;
      yield* board.access(first, {
        post: { kind: "done", text: "Arbitrary holder text", commit: "abcdef1" },
      });
      yield* TestClock.adjust("5 seconds");
      expect(queuedWakes).toEqual([]);
      const nextRun = RunId.make("next-waiter-run");
      yield* projections.apply({
        id: EventId.make("mode-waiter-follow-up"),
        type: "run.created",
        threadId: second,
        runId: nextRun,
        occurredAt: timestamp,
        payload: runPayload(second, "running", nextRun, 2),
      });
      yield* board.prepareChild(leadId, second);
      const receipt = board.reserveNotices(second, nextRun);
      expect(receipt?.text).toContain("first finished at abcdef1.");
      expect(receipt?.text).not.toContain("Arbitrary holder text");
      yield* receipt!.finish(true);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(TeamBoardTestkit.layerProjections, TeamBoard.layer).pipe(
          Layer.provide(ServerSettings.layerTest({ teamBoardHandOffs: true })),
          Layer.provideMerge(fixture),
        ),
      ),
    ),
);

it.effect(
  "does not drop an accepted steer right after sendToThread when startup consumed most of the 60s offer",
  () =>
    Effect.gen(function* () {
      const first = ThreadId.make("first");
      const second = ThreadId.make("second");
      const submitted: Array<{
        readonly commandId: string;
        readonly messageId: string;
        readonly text: string;
      }> = [];
      const { board, projections, timestamp, startRuntime, create, subagentPayload, runPayload } =
        yield* runtimeHarness({
          onSend: ({ threadId, mode, commandId, messageId, text }) =>
            Effect.sync(() => {
              if (
                threadId === second &&
                mode === "steer" &&
                text.includes("Steer me after starting")
              ) {
                submitted.push({ commandId, messageId, text });
                return true;
              }
              return false;
            }),
        });
      yield* create(leadId, false);
      for (const id of [first, second]) {
        yield* create(id, true);
        yield* projections.apply({
          id: EventId.make(`late-sub-${id}`),
          type: "subagent.updated",
          threadId: leadId,
          occurredAt: timestamp,
          payload: subagentPayload(id, "running"),
        });
      }
      yield* startRuntime;
      for (const id of [first, second]) {
        yield* projections.apply({
          id: EventId.make(`late-run-${id}`),
          type: "run.created",
          threadId: id,
          runId: RunId.make(`run-${id}`),
          occurredAt: timestamp,
          payload: runPayload(id, id === second ? "starting" : "running"),
        });
        yield* board.prepareChild(leadId, id);
      }

      // Offer starts at t=0 while second is starting.
      yield* board.access(first, {
        post: { kind: "question", to: "second", text: "Steer me after starting" },
      });
      // Startup consumes 50s of the 60s offer window, then second becomes running.
      for (let i = 0; i < 10; i++) yield* TestClock.adjust("5 seconds");
      yield* projections.apply({
        id: EventId.make("late-resume-second"),
        type: "run.updated",
        threadId: second,
        runId: RunId.make(`run-${second}`),
        occurredAt: timestamp,
        payload: runPayload(second, "running"),
      });
      // Next 5s tick (t=55s) submits sendToThread (persisting the steer message
      // to the chat transcript and queueing the provider-turn.steer outbox effect).
      yield* TestClock.adjust("5 seconds");
      yield* TestClock.adjust("1 second");
      expect(submitted).toHaveLength(1);
      const { commandId, messageId } = submitted[0]!;
      // Neither the initial offer nor a new 60s lease may expire the
      // committed worker request while it waits in the outbox.
      yield* TestClock.adjust("65 seconds");
      yield* board.tick;
      const receipt = board.reserveSteer(second, messageId, commandId);
      expect(receipt).toBeDefined();
      yield* receipt!.finish(true);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(TeamBoardTestkit.layerProjections, TeamBoard.layer).pipe(
          Layer.provide(ServerSettings.layerTest({ teamBoardHandOffs: true })),
          Layer.provideMerge(fixture),
        ),
      ),
    ),
);

it.effect(
  "retries steering a notice queued during a brief waiting phase once the run resumes running",
  () =>
    Effect.gen(function* () {
      const first = ThreadId.make("first");
      const second = ThreadId.make("second");
      const steered: string[] = [];
      const { board, projections, timestamp, startRuntime, create, subagentPayload, runPayload } =
        yield* runtimeHarness({
          onSend: ({ threadId, mode, text }) =>
            Effect.sync(() => {
              if (threadId === second && mode === "steer") {
                steered.push(text);
                return true;
              }
              return false;
            }),
        });
      yield* create(leadId, false);
      for (const id of [first, second]) {
        yield* create(id, true);
        yield* projections.apply({
          id: EventId.make(`wait-sub-${id}`),
          type: "subagent.updated",
          threadId: leadId,
          occurredAt: timestamp,
          payload: subagentPayload(id, "running"),
        });
      }
      yield* startRuntime;
      for (const id of [first, second]) {
        yield* projections.apply({
          id: EventId.make(`wait-run-${id}`),
          type: "run.created",
          threadId: id,
          runId: RunId.make(`run-${id}`),
          occurredAt: timestamp,
          payload: runPayload(id, id === second ? "waiting" : "running"),
        });
        yield* board.prepareChild(leadId, id);
      }

      // Notice arrives while second is briefly waiting (e.g. on an approval).
      yield* board.postUser({ threadId: leadId, text: "Steer me after 10s wait" });
      yield* TestClock.adjust("5 seconds");
      yield* TestClock.adjust("5 seconds");
      // Second resumes running well inside the 60s retry window.
      yield* projections.apply({
        id: EventId.make("wait-resume-second"),
        type: "run.updated",
        threadId: second,
        runId: RunId.make(`run-${second}`),
        occurredAt: timestamp,
        payload: runPayload(second, "running"),
      });
      yield* TestClock.adjust("5 seconds");
      yield* TestClock.adjust("5 seconds");
      expect(steered.some((text) => text.includes("Steer me after 10s wait"))).toBe(true);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(TeamBoardTestkit.layerProjections, TeamBoard.layer).pipe(
          Layer.provide(ServerSettings.layerTest({ teamBoardHandOffs: true })),
          Layer.provideMerge(fixture),
        ),
      ),
    ),
);
