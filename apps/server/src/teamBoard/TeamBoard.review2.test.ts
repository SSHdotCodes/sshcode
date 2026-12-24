// Review regressions for t3/push-board-rework (board-review-2) at a6751cbccf.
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
import { isRoutineTeamBoardNote } from "@t3tools/shared/teamBoardNote";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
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
import type { BoardMember, BoardTeam } from "./model.ts";

const fixture = ServerConfig.layerTest(process.cwd(), { prefix: "team-board-review2-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);
const plain = TeamBoard.layer.pipe(Layer.provideMerge(fixture));
const leadId = ThreadId.make("review2-lead");
const member = (name: string): BoardMember & { readonly runId: RunId } => ({
  name,
  threadId: ThreadId.make(`review2-chat-${name}`),
  taskId: NodeId.make(`review2-task-${name}`),
  runId: RunId.make(`review2-run-${name}`),
  cwd: `/fixture/${name}`,
  worktree: true,
});
const sol = member("Sol");
const neon = member("Neon");
const opus = member("Opus");
const team: BoardTeam = { leadId, repo: "review2-repo", members: [sol, neon, opus] };

it.effect("fires a wait when the holder did not survive a server restart", () =>
  Effect.gen(function* () {
    yield* Effect.gen(function* () {
      const board = yield* TeamBoard.TeamBoard;
      yield* board.updateTeam(team);
      yield* board.access(neon.threadId, { wait: { on: sol.name } });
    }).pipe(Effect.provide(TeamBoard.layer));

    // Process restarts: Sol died while live (so it was never in `ended`), and is
    // no longer active or pending. Neon and Opus are still active on the push.
    yield* Effect.gen(function* () {
      const board = yield* TeamBoard.TeamBoard;
      yield* board.updateTeam({ ...team, members: [neon, opus] });
      yield* board.tick;
      const owed = board.reserveNotices(neon.threadId, neon.runId);
      expect(owed?.text ?? "").toContain("Sol stopped");
    }).pipe(Effect.provide(TeamBoard.layer));
  }).pipe(
    Effect.provide(Layer.merge(fixture, ServerSettings.layerTest({ teamBoardHandOffs: true }))),
  ),
);

it.effect("lets the lead cancel a wait whose waiter did not survive a server restart", () =>
  Effect.gen(function* () {
    yield* Effect.gen(function* () {
      const board = yield* TeamBoard.TeamBoard;
      yield* board.updateTeam(team);
      yield* board.access(neon.threadId, { wait: { on: sol.name } });
    }).pipe(Effect.provide(TeamBoard.layer));

    // Process restarts: Neon died while live (not in `ended`); Sol and Opus remain.
    yield* Effect.gen(function* () {
      const board = yield* TeamBoard.TeamBoard;
      yield* board.updateTeam({ ...team, members: [sol, opus] });
      const cancelled = yield* Effect.result(
        board.access(leadId, { wait: { on: sol.name, for: neon.name, cancel: true } }),
      );
      expect(
        cancelled._tag === "Failure" ? cancelled.failure.message : cancelled.success.notice,
      ).toBe("Wait cancelled.");
    }).pipe(Effect.provide(TeamBoard.layer));
  }).pipe(
    Effect.provide(Layer.merge(fixture, ServerSettings.layerTest({ teamBoardHandOffs: true }))),
  ),
);

it.effect(
  "does not permanently block later steers when an aborted tool result races reserveSteer",
  () =>
    Effect.gen(function* () {
      const board = yield* TeamBoard.TeamBoard;
      yield* board.updateTeam({ leadId, repo: team.repo, members: [sol, neon] });
      const steered: string[] = [];
      // First directed note is offered for steering, then reserved by an in-flight
      // MCP tool call before EffectWorker calls reserveSteer.
      yield* board.access(sol.threadId, {
        post: { kind: "question", to: neon.name, text: "First note" },
      });
      const firstOffer = yield* board.notices.pipe(
        Stream.filter(({ threadId }) => threadId === neon.threadId),
        Stream.runHead,
      );
      expect(firstOffer._tag).toBe("Some");
      const firstId = firstOffer._tag === "Some" ? firstOffer.value.id : "";
      const toolResult = board.reserveNotices(neon.threadId, neon.runId);
      expect(toolResult?.text).toContain("First note");
      // EffectWorker runs while the HTTP response is still flushing and sees undefined.
      expect(board.reserveSteer(neon.threadId, `team-board:${firstId}`)).toBeUndefined();
      // The HTTP connection drops before completing; the reservation is released.
      yield* toolResult!.finish(false);

      const collector = yield* board.notices.pipe(
        Stream.filter(({ threadId }) => threadId === neon.threadId),
        Stream.runForEach((notice) =>
          Effect.gen(function* () {
            const receipt = board.reserveSteer(neon.threadId, `team-board:${notice.id}`);
            if (receipt === undefined) return;
            steered.push(notice.text);
            yield* receipt.finish(true);
          }),
        ),
        Effect.forkChild,
      );
      yield* board.postUser({ threadId: leadId, text: "Stop and rebase now" });
      for (let i = 0; i < 4; i++) {
        yield* TestClock.adjust("3 minutes");
        yield* board.tick;
      }
      yield* Fiber.interrupt(collector);
      expect(steered.some((text) => text.includes("Stop and rebase now"))).toBe(true);
    }).pipe(Effect.provide(plain)),
);

it.effect("keeps subagent kickoff guidance hidden as a routine board note", () =>
  Effect.gen(function* () {
    const board = yield* TeamBoard.TeamBoard;
    yield* board.updateTeam({ leadId, repo: team.repo, members: [sol, neon] });
    yield* board.queueGuidance(neon.threadId, neon.runId);
    const offered = yield* board.notices.pipe(
      Stream.filter(({ threadId, guidance }) => threadId === neon.threadId && guidance === true),
      Stream.runHead,
    );
    expect(offered._tag).toBe("Some");
    const notice = offered._tag === "Some" ? offered.value : undefined;
    expect(isRoutineTeamBoardNote(`team-board:${notice!.id}`, notice!.text)).toBe(true);
  }).pipe(Effect.provide(plain)),
);

const runtimeFixture = (options: {
  readonly onSend: (input: {
    readonly threadId: ThreadId;
    readonly mode: string;
    readonly text: string;
    readonly commandId: string;
    readonly limit: DispatchModeLimitValue | undefined;
  }) => Effect.Effect<void>;
  readonly isMissing?: (id: ThreadId) => boolean;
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
    const projectId = ProjectId.make("review2-project");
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
                options.isMissing?.(id) ? Effect.succeed(null) : projections.getThreadShell(id),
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
              sendToThread: ({ text, threadId, mode, commandId }) =>
                Effect.gen(function* () {
                  const limit = yield* DispatchModeLimit;
                  yield* options.onSend({ threadId, mode, text, limit, commandId });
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
          // These siblings coordinate in the lead's checkout by default.
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: {
            parentThreadId: child ? leadId : null,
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
    const runPayload = (
      threadId: ThreadId,
      status: "starting" | "running" | "waiting" | "completed",
    ) => ({
      id: RunId.make(`run-${threadId}`),
      threadId,
      ordinal: 1,
      providerInstanceId: instanceId,
      modelSelection,
      providerThreadId: null,
      userMessageId: MessageId.make(`input-${threadId}`),
      rootNodeId: null,
      activeAttemptId: null,
      status,
      requestedAt: timestamp,
      startedAt: timestamp,
      completedAt: status === "completed" ? timestamp : null,
      checkpointId: null,
      contextHandoffId: null,
    });
    const first = ThreadId.make("first");
    const second = ThreadId.make("second");
    yield* create(leadId, false);
    for (const threadId of [first, second]) {
      yield* create(threadId, true);
      yield* projections.apply({
        id: EventId.make(`assigned-${threadId}`),
        type: "subagent.updated",
        threadId: leadId,
        occurredAt: timestamp,
        payload: {
          id: NodeId.make(`task-${threadId}`),
          threadId: leadId,
          childThreadId: threadId,
          runId: null,
          parentNodeId: NodeId.make("parent-node"),
          origin: "app_owned",
          createdBy: "user",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: instanceId,
          providerThreadId: null,
          nativeTaskRef: null,
          prompt: "Fixture task",
          title: threadId,
          model: "fixture",
          status: "running",
          result: null,
          startedAt: timestamp,
          completedAt: null,
          updatedAt: timestamp,
        },
      });
    }
    yield* startRuntime;
    return { board, projections, timestamp, first, second, runPayload };
  });

it.effect(
  "does not permanently block later steers when a waiting run outlasts the 60s retry window",
  () =>
    Effect.gen(function* () {
      const steered: string[] = [];
      const targetThread = ThreadId.make("second");
      const { board, projections, timestamp, first, second, runPayload } = yield* runtimeFixture({
        onSend: ({ threadId, mode, text }) =>
          Effect.sync(() => {
            if (threadId === targetThread && mode === "steer") steered.push(text);
          }),
      });
      for (const threadId of [first, second]) {
        yield* projections.apply({
          id: EventId.make(`start-${threadId}`),
          type: "run.created",
          threadId,
          runId: RunId.make(`run-${threadId}`),
          occurredAt: timestamp,
          payload: runPayload(threadId, threadId === second ? "waiting" : "running"),
        });
        yield* board.prepareChild(leadId, threadId);
      }
      // First note arrives while `second` is waiting (e.g. on an approval or nested subagent).
      yield* board.access(first, {
        post: { kind: "question", to: "second", text: "Waiting-phase note" },
      });
      // Exceed the 60s pendingNotices retry window while `second` stays waiting.
      for (let i = 0; i < 14; i++) yield* TestClock.adjust("5 seconds");
      // `second` resumes running; user sends a new high-priority message.
      yield* projections.apply({
        id: EventId.make("resume-second"),
        type: "run.updated",
        threadId: second,
        runId: RunId.make(`run-${second}`),
        occurredAt: timestamp,
        payload: runPayload(second, "running"),
      });
      yield* board.postUser({ threadId: leadId, text: "Stop and rebase now" });
      for (let i = 0; i < 4; i++) yield* TestClock.adjust("5 seconds");
      expect(steered.some((text) => text.includes("Stop and rebase now"))).toBe(true);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(TeamBoardTestkit.layerProjections, TeamBoard.layer).pipe(
          Layer.provide(ServerSettings.layerTest({ teamBoardHandOffs: true })),
          Layer.provideMerge(fixture),
        ),
      ),
    ),
);

it.effect("applies DispatchModeLimit to idle wait wakes from a lower-privilege sibling", () =>
  Effect.gen(function* () {
    const wakeLimit = yield* Deferred.make<DispatchModeLimitValue | undefined>();
    const targetThread = ThreadId.make("second");
    const { board, projections, timestamp, first, second, runPayload } = yield* runtimeFixture({
      threadModes: {
        first: { runtimeMode: "approval-required", interactionMode: "plan" },
        second: { runtimeMode: "full-access", interactionMode: "default" },
      },
      onSend: ({ threadId, mode, limit }) =>
        threadId === targetThread && mode === "queue"
          ? Deferred.succeed(wakeLimit, limit).pipe(Effect.asVoid)
          : Effect.void,
    });
    for (const threadId of [first, second]) {
      yield* projections.apply({
        id: EventId.make(`live-${threadId}`),
        type: "run.created",
        threadId,
        runId: RunId.make(`run-${threadId}`),
        occurredAt: timestamp,
        payload: runPayload(threadId, "running"),
      });
      yield* board.prepareChild(leadId, threadId);
    }
    yield* board.access(second, { wait: { on: "first" } });
    // Waiter finishes its turn and goes idle.
    yield* projections.apply({
      id: EventId.make("idle-second"),
      type: "run.updated",
      threadId: second,
      runId: RunId.make(`run-${second}`),
      occurredAt: timestamp,
      payload: runPayload(second, "completed"),
    });
    yield* board.endRun({ threadId: second, runId: RunId.make(`run-${second}`) });
    // Lower-privilege holder finishes with free-form text, waking idle `second`.
    yield* board.access(first, {
      post: { kind: "done", text: "Arbitrary holder text", commit: "abcdef1" },
    });
    expect(yield* Deferred.await(wakeLimit)).toEqual({
      runtimeMode: "approval-required",
      interactionMode: "plan",
    });
  }).pipe(
    Effect.provide(
      Layer.mergeAll(TeamBoardTestkit.layerProjections, TeamBoard.layer).pipe(
        Layer.provide(ServerSettings.layerTest({ teamBoardHandOffs: true })),
        Layer.provideMerge(fixture),
      ),
    ),
  ),
);

it.effect("interleaves runtime dispatch and wait recovery, seed 991728", () =>
  Effect.gen(function* () {
    const seed = 991728;
    let random = seed;
    const choose = (limit: number) => {
      random ^= random << 13;
      random ^= random >>> 17;
      random ^= random << 5;
      return (random >>> 0) % limit;
    };

    const delivered = new Set<string>();
    for (let epoch = 0; epoch < 3; epoch++) {
      yield* Effect.gen(function* () {
        let senderMissing = false;
        const target = ThreadId.make("second");
        const sent = new Map<string, string>();
        const attempts = new Set<string>();
        const duplicates: string[] = [];
        const { board, projections, timestamp, first, second, runPayload } = yield* runtimeFixture({
          isMissing: (id) => senderMissing && id === ThreadId.make("first"),
          onSend: ({ threadId, mode, text, commandId }) =>
            Effect.sync(() => {
              if (threadId !== target || mode !== "steer") return;
              // Restart can resubmit a stable id to the command log. A single
              // runtime must never create a fresh command on a timeout.
              if (attempts.has(commandId)) duplicates.push(commandId);
              attempts.add(commandId);
              sent.set(commandId, text);
            }),
        });
        const secondRun = (i: number) => RunId.make(`run-second-${epoch}-${i}`);
        let current = secondRun(0);
        let event = 0;
        const update = (
          status: Parameters<typeof runPayload>[1],
          type: "run.created" | "run.updated" = "run.updated",
          id = current,
          ordinal = 1,
        ) =>
          projections.apply({
            id: EventId.make(`random-event-${event++}`),
            type,
            threadId: second,
            runId: id,
            occurredAt: timestamp,
            payload: { ...runPayload(second, status), id, ordinal },
          });
        yield* projections.apply({
          id: EventId.make("random-first-start"),
          type: "run.created",
          threadId: first,
          runId: RunId.make("run-first"),
          occurredAt: timestamp,
          payload: runPayload(first, "running"),
        });
        yield* update("running", "run.created");
        for (const id of [first, second]) yield* board.prepareChild(leadId, id);
        if (epoch > 0) {
          const label = `seed ${seed}, recovered epoch ${epoch}`;
          expect((yield* board.access(leadId, {})).notice, label).toContain("second → first");
          if (epoch === 1) {
            expect(
              (yield* board.access(leadId, {
                wait: { on: first, for: second, cancel: true },
              })).notice,
              label,
            ).toBe("Wait cancelled.");
          } else {
            yield* board.access(first, {
              post: {
                kind: "done",
                text: "Finished after restart",
                files: [`pending-${epoch - 1}.ts`],
                commit: "abcdef1",
              },
            });
          }
          expect((yield* board.access(leadId, {})).notice ?? "", label).not.toContain(
            "second → first",
          );
        }
        const other = {
          ...team,
          leadId: ThreadId.make("random-other-lead"),
          repo: "random-other-repo",
        };
        yield* board.updateTeam(other);

        let ordinal = 1;
        for (let step = 0; step < 16; step++) {
          const label = `seed ${seed}, epoch ${epoch}, step ${step}`;
          const action = choose(6);
          if (action <= 1) {
            yield* update(action === 0 ? "waiting" : "starting", "run.updated", current, ordinal);
            yield* board.postUser({ threadId: leadId, text: `Waiting ${epoch}-${step}` });
            yield* TestClock.adjust(action === 0 ? "65 seconds" : "5 seconds");
            if (action === 1) {
              const attachment = board.reserveNotices(second, current);
              if (attachment !== undefined) yield* attachment.finish(false);
            }
            yield* update("running", "run.updated", current, ordinal);
          } else if (action <= 4) {
            const file = `piece-${epoch}-${step}.ts`;
            yield* board.access(first, { post: { kind: "claim", text: "Edit", files: [file] } });
            yield* board.access(second, { wait: { on: "first", files: [file] } });
            expect((yield* board.access(leadId, {})).notice, label).toContain("second → first");
            if (action <= 3) {
              const actor = action === 2 ? leadId : second;
              const result = yield* board.access(actor, {
                wait: { on: first, cancel: true, ...(actor === leadId ? { for: second } : {}) },
              });
              expect(result.notice, label).toBe("Wait cancelled.");
              yield* board.access(first, {
                post: { kind: "release", text: "Released", files: [file] },
              });
            } else {
              senderMissing = true;
              yield* board.access(first, {
                post: { kind: "done", text: "Done", files: [file], commit: "abcdef1" },
              });
            }
            expect((yield* board.access(leadId, {})).notice ?? "", label).not.toContain(
              "second → first",
            );
          } else {
            yield* update("completed", "run.updated", current, ordinal);
            yield* board.endRun({ threadId: second, runId: current });
            yield* board.postUser({ threadId: leadId, text: `Idle ${epoch}-${step}` });
            current = secondRun(step + 1);
            yield* update("running", "run.created", current, ++ordinal);
            yield* board.prepareChild(leadId, second);
          }

          yield* board.postUser({ threadId: other.leadId, text: "Foreign board" });
          const probe = `Probe ${epoch}-${step}`;
          yield* board.postUser({ threadId: leadId, text: probe });
          yield* TestClock.adjust("5 seconds");
          yield* board.tick;
          yield* TestClock.adjust("5 seconds");
          expect(
            [...sent.values()].some((text) => text.includes(probe)),
            label,
          ).toBe(true);
          expect(duplicates, label).toEqual([]);
          senderMissing = false;

          for (let n = 0; n < 8; n++) {
            const receipt = board.reserveNotices(second, current);
            if (receipt === undefined) break;
            expect(receipt.text, label).not.toContain("Foreign board");
            for (const { id } of receipt.notices) {
              expect(delivered.has(id), label).toBe(false);
              delivered.add(id);
            }
            yield* receipt.finish(true);
          }
          for (const reader of other.members) {
            const receipt = board.reserveNotices(reader.threadId, reader.runId);
            expect(receipt?.text, label).toContain("Foreign board");
            expect(receipt?.text, label).not.toContain(probe);
            yield* receipt!.finish(true);
          }
        }
        if (epoch < 2) {
          const file = `pending-${epoch}.ts`;
          yield* board.access(first, { post: { kind: "claim", text: "Edit", files: [file] } });
          yield* board.access(second, { wait: { on: first, files: [file] } });
        }
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(TeamBoardTestkit.layerProjections, TeamBoard.layer)),
      );
    }
  }).pipe(
    Effect.provide(Layer.merge(fixture, ServerSettings.layerTest({ teamBoardHandOffs: true }))),
  ),
);
