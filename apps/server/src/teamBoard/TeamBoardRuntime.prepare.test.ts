import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as TeamBoard from "./TeamBoard.ts";
import * as TeamBoardTestkit from "./TeamBoard.testkit.ts";
import * as TeamBoardGitTestkit from "./TeamBoardGit.testkit.ts";
import { readRosterChildren } from "./TeamBoardRoster.ts";
import * as TeamBoardRuntime from "./TeamBoardRuntime.ts";
import type { BoardTeam } from "./model.ts";

const lead = ThreadId.make("lead");
const projectId = ProjectId.make("project");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "fixture" };

const makeChats = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  let events = 0;
  const nextEvent = () => ({ id: EventId.make(`event-${++events}`), occurredAt: now });
  const createChat = (
    threadId: ThreadId,
    options: { readonly worktreePath?: string; readonly teamBoard?: boolean } = {},
  ) =>
    projections.apply({
      ...nextEvent(),
      type: "thread.created",
      threadId,
      payload: {
        id: threadId,
        projectId,
        title: threadId,
        providerInstanceId: instanceId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: options.worktreePath ?? null,
        activeProviderThreadId: null,
        lineage: {
          parentThreadId: threadId === lead ? null : lead,
          relationshipToParent: threadId === lead ? null : "subagent",
          rootThreadId: lead,
          ...(options.teamBoard === undefined ? {} : { teamBoard: options.teamBoard }),
        },
        forkedFrom: null,
        createdBy: "user",
        creationSource: "web",
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
    });
  const createRun = (threadId: ThreadId, run: Partial<OrchestrationV2Run> = {}) => {
    const id = run.id ?? RunId.make(`run-${threadId}`);
    return projections.apply({
      ...nextEvent(),
      type: "run.created",
      threadId,
      runId: id,
      payload: {
        threadId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make(`input-${id}`),
        rootNodeId: null,
        activeAttemptId: null,
        status: "starting",
        requestedAt: now,
        startedAt: null,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
        ...run,
        id,
      },
    });
  };
  const assign = (childThreadId: ThreadId) =>
    projections.apply({
      ...nextEvent(),
      type: "subagent.updated",
      threadId: lead,
      payload: {
        id: NodeId.make(`task-${childThreadId}`),
        threadId: lead,
        childThreadId,
        runId: null,
        parentNodeId: NodeId.make("parent-node"),
        origin: "app_owned",
        createdBy: "agent",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: instanceId,
        providerThreadId: null,
        nativeTaskRef: null,
        prompt: "Fixture task",
        title: childThreadId,
        model: "fixture",
        status: "running",
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
    });
  return { projections, createChat, createRun, assign };
});

it.effect("children that prepare together share a roster check and each finds itself on it", () =>
  Effect.gen(function* () {
    const { projections, createChat, createRun, assign } = yield* makeChats;
    const children = Array.from({ length: 60 }, (_, index) => ThreadId.make(`child-${index}`));
    yield* createChat(lead);
    for (const child of children) {
      yield* createChat(child);
      yield* assign(child);
    }
    const firstCheckRead = yield* Deferred.make<void>();
    const finishFirstCheck = yield* Deferred.make<void>();
    let chatReads = 0;
    let rosterReads = 0;
    let team: BoardTeam | undefined;
    let prepare!: Parameters<TeamBoard.TeamBoard["Service"]["registerChildPreparation"]>[0];
    yield* Layer.build(
      TeamBoardRuntime.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(TeamBoard.TeamBoard)({
              registerMergeCheck: () => {},
              registerFinalScan: () => {},
              registerSubagent: () => {},
              registerChildPreparation: (listener) => {
                prepare = listener;
              },
              memberAvailable: () => false,
              tracksRepo: () => true,
              updateTeam: (input) =>
                Effect.gen(function* () {
                  // The first check has read its siblings and is still busy with them.
                  yield* Deferred.succeed(firstCheckRead, undefined);
                  yield* Deferred.await(finishFirstCheck);
                  team = input;
                }),
              restorableRepos: new Map(),
              activeTeams: () => [],
              tick: Effect.void,
              editRefreshes: Stream.empty,
              notices: Stream.empty,
              availabilityChanges: Stream.empty,
            } satisfies Partial<TeamBoard.TeamBoard["Service"]> as never),
            TeamBoardGitTestkit.layerLabCheckouts,
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              execute: () =>
                Effect.succeed({
                  stdout: "/lab/.git\n",
                  stderr: "",
                  exitCode: ChildProcessSpawner.ExitCode(0),
                  stdoutTruncated: false,
                  stderrTruncated: false,
                }),
            }),
            Layer.mock(EventSink.EventSinkV2)({
              latestSequence: () => Effect.succeed(0),
              stream: () => Stream.empty,
            }),
            Layer.mock(ProjectStore.ProjectStoreV2)({
              get: () => Effect.succeed(Option.some({ workspaceRoot: "/lab/root" } as never)),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({}),
            Layer.succeed(ProjectionStore.ProjectionStoreV2, {
              ...projections,
              getThreadRecords: (threadId, fields, filter) => {
                if (threadId !== lead) chatReads += 1;
                return projections.getThreadRecords(threadId, fields, filter);
              },
            }),
          ),
        ),
      ),
    );
    /** Each start opens its provider with the board as it is when its check is done. */
    const start = (threadId: ThreadId) =>
      createRun(threadId).pipe(
        Effect.andThen(prepare(lead, threadId)),
        Effect.andThen(
          Effect.sync(() =>
            assert.isTrue(team?.members.some((member) => member.threadId === threadId)),
          ),
        ),
      );
    const countRosterReads = Effect.provideService(Statement.CurrentTransformer, (statement) => {
      if (statement.compile()[0].includes('AS "worktreeBaseRef"')) rosterReads += 1;
      return Effect.succeed(statement);
    });
    yield* Effect.gen(function* () {
      yield* createRun(children[0]!);
      yield* prepare(lead, children[0]!);
      const second = yield* Effect.forkChild(start(children[1]!));
      yield* Deferred.await(firstCheckRead);
      // These have no run yet in what the first check read, so they need the next one.
      const rest = yield* Effect.forEach(children.slice(2), (child) =>
        Effect.gen(function* () {
          const asked = yield* Deferred.make<void>();
          const fiber = yield* createRun(child).pipe(
            Effect.andThen(Deferred.succeed(asked, undefined)),
            Effect.andThen(prepare(lead, child)),
            Effect.andThen(
              Effect.sync(() =>
                assert.isTrue(team?.members.some((member) => member.threadId === child)),
              ),
            ),
            Effect.forkChild,
          );
          yield* Deferred.await(asked);
          return fiber;
        }),
      );
      yield* Deferred.succeed(finishFirstCheck, undefined);
      yield* Fiber.join(second);
      yield* Effect.forEach(rest, Fiber.join, { discard: true });
    }).pipe(countRosterReads);
    assert.strictEqual(team?.members.length, children.length);
    assert.strictEqual(rosterReads, 2);
    assert.strictEqual(chatReads, 0);
  }).pipe(
    Effect.scoped,
    Effect.provide(TeamBoardTestkit.layerProjections.pipe(Layer.provideMerge(NodeServices.layer))),
  ),
);

it.effect("reads for each child what one read per chat found", () =>
  Effect.gen(function* () {
    const { projections, createChat, createRun } = yield* makeChats;
    const id = (name: string) => ThreadId.make(name);
    const baseRef = "a".repeat(40);
    yield* createChat(id("no-run"));
    yield* createChat(id("not-ready"));
    yield* createRun(id("not-ready"), { status: "preparing" });
    yield* createChat(id("queued-behind"), { teamBoard: false });
    yield* createRun(id("queued-behind"), { status: "running" });
    yield* createRun(id("queued-behind"), {
      id: RunId.make("queued-run"),
      ordinal: 2,
      status: "queued",
    });
    yield* createChat(id("worktree"), { worktreePath: "/lab/worktree", teamBoard: true });
    yield* createRun(id("worktree"), { id: RunId.make("cut-run"), status: "cancelled" });
    yield* createRun(id("worktree"), {
      id: RunId.make("resumed-run"),
      ordinal: 2,
      status: "waiting",
      restartContinuationOfRunId: RunId.make("cut-run"),
      workspacePreparation: { type: "worktree", baseRef },
    });
    yield* createChat(id("own-folder"));
    yield* createRun(id("own-folder"), { workspacePreparation: { type: "root" } });
    const ids = ["no-run", "not-ready", "queued-behind", "worktree", "own-folder"].map(id);

    const children = yield* readRosterChildren([...ids, id("gone")]);
    assert.strictEqual(children.size, ids.length);
    for (const threadId of ids) {
      const chat = yield* projections.getThreadRecords(threadId, ["runs"], {
        activeRunsOnly: true,
      });
      const run = chat.runs.findLast((candidate) =>
        ["starting", "running", "waiting"].includes(candidate.status),
      );
      assert.deepStrictEqual(children.get(threadId), {
        threadId,
        projectId: chat.thread.projectId,
        worktreePath: chat.thread.worktreePath,
        lineage: chat.thread.lineage,
        runId: run?.id ?? null,
        worktreeBaseRef:
          run?.workspacePreparation?.type === "worktree" ? run.workspacePreparation.baseRef : null,
        restartContinuationOfRunId: run?.restartContinuationOfRunId ?? null,
      });
    }
    assert.strictEqual(children.get(id("worktree"))?.worktreeBaseRef, baseRef);
    assert.strictEqual((yield* readRosterChildren([])).size, 0);
  }).pipe(Effect.provide(TeamBoardTestkit.layerProjections)),
);
