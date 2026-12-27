import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  TurnItemId,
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
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";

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
import type { BoardPair, BoardTeam } from "./model.ts";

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
    yield* createChat(id("tried-again"));
    yield* createRun(id("tried-again"), { id: RunId.make("failed-run"), status: "failed" });
    yield* createRun(id("tried-again"), {
      id: RunId.make("retry-run"),
      ordinal: 2,
      status: "running",
      providerRetryContinuationOfRunId: RunId.make("failed-run"),
    });
    const ids = [
      "no-run",
      "not-ready",
      "queued-behind",
      "worktree",
      "own-folder",
      "tried-again",
    ].map(id);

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
        continuesRunId:
          run?.restartContinuationOfRunId ?? run?.providerRetryContinuationOfRunId ?? null,
      });
    }
    assert.strictEqual(children.get(id("worktree"))?.worktreeBaseRef, baseRef);
    assert.strictEqual(children.get(id("worktree"))?.continuesRunId, "cut-run");
    assert.strictEqual(children.get(id("tried-again"))?.continuesRunId, "failed-run");
    assert.strictEqual((yield* readRosterChildren([])).size, 0);
  }).pipe(Effect.provide(TeamBoardTestkit.layerProjections)),
);

const head = "a".repeat(40);
/** What the board calls the repository at `/lab/.git`: the start of the path's SHA-256. */
const labRepo = "d1e176f2d8845d855051";
/** The runtime beside a board that only keeps what it is told, over checkouts with one new file. */
const startRuntime = (options: {
  readonly projectRoot?: () => string;
  readonly topLevel?: (cwd: string) => string;
  readonly headAt?: (cwd: string) => string;
  readonly projections: ProjectionStore.ProjectionStoreV2["Service"];
  readonly openRepos?: ReadonlySet<string>;
  readonly events?: Partial<EventSink.EventSinkV2["Service"]>;
  /** What `git status` lists in a checkout, instead of the one new file. */
  readonly status?: (cwd: string) => string;
  readonly onNotice?: (threadId: ThreadId) => void;
}) =>
  Effect.gen(function* () {
    let mergeCheck: Parameters<TeamBoard.TeamBoard["Service"]["registerMergeCheck"]>[0] = () =>
      Effect.succeed(undefined);
    const updates: Array<BoardTeam> = [];
    const compared: Array<ReadonlyArray<BoardPair>> = [];
    const told: Array<string> = [];
    const openRepos = options.openRepos ?? new Set<string>();
    yield* Layer.build(
      TeamBoardRuntime.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(TeamBoard.TeamBoard)({
              registerMergeCheck: (check) => {
                mergeCheck = check;
              },
              registerFinalScan: () => {},
              registerSubagent: () => {},
              registerChildPreparation: () => {},
              memberAvailable: () => false,
              tracksRepo: () => true,
              updateTeam: (input) => Effect.sync(() => void updates.push(input)),
              restorableRepos: new Map(openRepos.size === 0 ? [] : [[lead, openRepos]]),
              recoverRepos: () => Effect.succeed(openRepos),
              activeTeams: () =>
                updates.slice(-1).map((team) => ({
                  ...team,
                  pushId: "push",
                  participants: team.members,
                  previousEdits: new Map(),
                })),
              updateEdits: ({ pairs }) => Effect.sync(() => compared.push(pairs)),
              queueNotice: ({ threadId }, text) =>
                Effect.sync(() => {
                  told.push(`${threadId}: ${text}`);
                  options.onNotice?.(threadId);
                }),
              tick: Effect.void,
              editRefreshes: Stream.empty,
              notices: Stream.empty,
              availabilityChanges: Stream.empty,
            } satisfies Partial<TeamBoard.TeamBoard["Service"]> as never),
            TeamBoardGitTestkit.layerLabCheckouts,
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              execute: ({ args, cwd }) =>
                Effect.succeed({
                  stdout: args.includes("--git-common-dir")
                    ? "/lab/.git\n"
                    : args.includes("--show-toplevel")
                      ? `${options.topLevel?.(cwd) ?? cwd}\n`
                      : args.includes("status")
                        ? `# branch.oid ${head}\0${options.status?.(cwd) ?? "? new.ts\0"}`
                        : args.includes("diff")
                          ? ""
                          : `${options.headAt?.(cwd) ?? head}\n`,
                  stderr: "",
                  exitCode: ChildProcessSpawner.ExitCode(0),
                  stdoutTruncated: false,
                  stderrTruncated: false,
                }),
            }),
            Layer.mock(EventSink.EventSinkV2)({
              latestSequence: () => Effect.succeed(0),
              stream: () => Stream.empty,
              ...options.events,
            }),
            Layer.mock(ProjectStore.ProjectStoreV2)({
              get: () =>
                Effect.succeed(
                  Option.some({ workspaceRoot: options.projectRoot?.() ?? "/lab/root" } as never),
                ),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({}),
            Layer.succeed(ProjectionStore.ProjectionStoreV2, options.projections),
          ),
        ),
      ),
    );
    return { updates, compared, told, mergeCheck };
  });

it.effect("merge checks follow a project to its new checkout", () =>
  Effect.gen(function* () {
    const { projections, createChat } = yield* makeChats;
    yield* createChat(lead);
    let folder = "/lab/root";
    const { mergeCheck } = yield* startRuntime({
      projections,
      projectRoot: () => folder,
      headAt: (cwd) => (cwd === "/lab/moved" ? "b".repeat(40) : head),
    });
    assert.equal((yield* mergeCheck(lead, labRepo, []))?.target, "HEAD aaaaaaaa");
    folder = "/lab/moved";
    assert.equal((yield* mergeCheck(lead, labRepo, []))?.target, "HEAD bbbbbbbb");
  }).pipe(
    Effect.scoped,
    Effect.provide(TeamBoardTestkit.layerProjections.pipe(Layer.provideMerge(NodeServices.layer))),
  ),
);

it.effect("subagents that work in their lead's worktree are not told of each other's edits", () =>
  Effect.gen(function* () {
    const { projections, createChat, createRun, assign } = yield* makeChats;
    const shared = "/lab/lead";
    yield* createChat(lead, { worktreePath: shared });
    for (const child of ["child-1", "child-2"].map((id) => ThreadId.make(id))) {
      yield* createChat(child, { worktreePath: shared, teamBoard: true });
      yield* assign(child);
      yield* createRun(child, { status: "running" });
    }
    const { updates, compared } = yield* startRuntime({ projections });
    assert.strictEqual(updates.at(-1)?.members.length, 2);
    yield* TestClock.adjust("60 seconds");
    assert.isAbove(compared.length, 0);
    assert.deepStrictEqual(compared.flat(), []);
  }).pipe(
    Effect.scoped,
    Effect.provide(TeamBoardTestkit.layerProjections.pipe(Layer.provideMerge(NodeServices.layer))),
  ),
);

it.effect("a failed read at the start neither ends an open board nor stops the roster", () =>
  Effect.gen(function* () {
    const { projections, createChat, createRun, assign } = yield* makeChats;
    yield* createChat(lead);
    for (const child of ["child-1", "child-2"].map((id) => ThreadId.make(id))) {
      yield* createChat(child);
      yield* assign(child);
      yield* createRun(child, { status: "running" });
    }
    let failedReads = 0;
    let subscriptions = 0;
    const starting = yield* startRuntime({
      openRepos: new Set([labRepo]),
      projections: {
        ...projections,
        getThreadRecords: (threadId, fields, filter) =>
          Effect.suspend(() =>
            threadId === lead && failedReads++ === 0
              ? Effect.fail(new ProjectionStore.ProjectionStoreReadError({ threadId }))
              : projections.getThreadRecords(threadId, fields, filter),
          ),
      },
      events: {
        stream: () =>
          Stream.suspend(() =>
            subscriptions++ === 0
              ? Stream.fail(new EventSink.EventSinkStreamError({}))
              : Stream.empty,
          ),
      },
    }).pipe(Effect.forkChild({ startImmediately: true }));
    const started = () => starting.pollUnsafe() !== undefined && subscriptions === 2;
    for (let i = 0; i < 100 && !started(); i++) {
      yield* TestClock.adjust("1 second");
      yield* TestClock.withLive(Effect.sleep("1 millis"));
    }
    const { updates } = yield* Fiber.join(starting);
    for (const { members } of updates) assert.strictEqual(members.length, 2);
    assert.isAbove(updates.length, 0);
    assert.strictEqual(subscriptions, 2);
  }).pipe(
    Effect.scoped,
    Effect.provide(TeamBoardTestkit.layerProjections.pipe(Layer.provideMerge(NodeServices.layer))),
  ),
);

it.effect("an open board whose lead chat is gone ends without holding the start up", () =>
  Effect.gen(function* () {
    const { projections } = yield* makeChats;
    const starting = yield* startRuntime({
      projections,
      openRepos: new Set([labRepo]),
    }).pipe(Effect.forkChild({ startImmediately: true }));
    // The clock stands still, so a start that waits to read the chat again never ends.
    for (let i = 0; i < 1_000 && starting.pollUnsafe() === undefined; i++)
      yield* TestClock.withLive(Effect.sleep("5 millis"));
    assert.isDefined(starting.pollUnsafe());
    const { updates } = yield* Fiber.join(starting);
    assert.deepStrictEqual(
      updates.map(({ members }) => members),
      [[]],
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(TeamBoardTestkit.layerProjections.pipe(Layer.provideMerge(NodeServices.layer))),
  ),
);

it.effect("two subagents that change the same lines are told so also in a big team", () =>
  Effect.gen(function* () {
    const { projections, createChat, createRun, assign } = yield* makeChats;
    yield* createChat(lead);
    for (const child of ["child-1", "child-2", "child-3"].map((id) => ThreadId.make(id))) {
      yield* createChat(child, { worktreePath: `/lab/${child}`, teamBoard: true });
      yield* assign(child);
      yield* createRun(child, { status: "running" });
    }
    // All three touch the same files in different places. Two of them also add the same file.
    const touched = Array.from(
      { length: 127 },
      (_, index) => `1 .M N... 100644 100644 100644 ${head} ${head} file-${index}.ts\0`,
    ).join("");
    const { compared } = yield* startRuntime({
      projections,
      status: (cwd) => (cwd === "/lab/child-1" ? touched : `${touched}? new.ts\0`),
    });
    // The clock only moves once no scan is under way: it would run into its time limit.
    for (let i = 0; i < 2_000 && !compared.at(-1)?.length; i++) {
      yield* TestClock.withLive(Effect.sleep("5 millis"));
      if (i % 400 === 399) yield* TestClock.adjust("60 seconds");
    }
    assert.strictEqual(compared.at(-1)?.length, 256);
    assert.deepStrictEqual(
      compared.at(-1)?.filter(({ severity }) => severity > 0),
      [
        {
          a: NodeId.make("task-child-2"),
          b: NodeId.make("task-child-3"),
          path: "new.ts",
          severity: 1,
        },
      ],
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(TeamBoardTestkit.layerProjections.pipe(Layer.provideMerge(NodeServices.layer))),
  ),
);

it.effect("a helper that works in a subagent's own worktree is not another chat to it", () =>
  Effect.gen(function* () {
    const { projections, createChat, createRun, assign } = yield* makeChats;
    const folders = {
      "child-1": "/lab/child-1",
      "child-2": "/lab/child-2",
      helper: "/lab/child-1",
      elsewhere: "/lab/elsewhere",
    };
    yield* createChat(lead);
    for (const [name, worktreePath] of Object.entries(folders)) {
      const chat = ThreadId.make(name);
      yield* createChat(chat, { worktreePath, teamBoard: true });
      if (name.startsWith("child")) yield* assign(chat);
      yield* createRun(chat, { status: "running" });
    }
    const { told, compared } = yield* startRuntime({
      projections,
      status: (cwd) => (cwd === "/lab/child-1" ? "? parser.ts\0" : "? settings.ts\0"),
    });
    // The third look at the team begins when the first two looks at all chats are over.
    for (let i = 0; i < 2_000 && compared.length < 3; i++) {
      yield* TestClock.withLive(Effect.sleep("5 millis"));
      if (i % 40 === 39) yield* TestClock.adjust("60 seconds");
    }
    assert.deepStrictEqual(told, [
      "child-2: Another chat in this repo is also changing settings.ts.",
    ]);
  }).pipe(
    Effect.scoped,
    Effect.provide(TeamBoardTestkit.layerProjections.pipe(Layer.provideMerge(NodeServices.layer))),
  ),
);

it.effect.each(["plain", "absolute link", "relative link", "beside the project"] as const)(
  "credits early edits in the current run without blaming it for pre-existing files (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const { projections, createChat, createRun, assign } = yield* makeChats;
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(dir + "/real");
      yield* fs.symlink(dir + "/real", dir + "/link");
      const beside = scenario === "beside the project";
      if (beside) yield* fs.makeDirectory(dir + "/real/app");
      const cwd = scenario === "plain" ? "/lab/root" : dir + (beside ? "/link/app" : "/link");
      const physical =
        scenario === "plain" ? cwd : yield* fs.realPath(beside ? dir + "/link" : cwd);
      const edited = beside ? "lib/settings.ts" : "settings.ts";
      yield* createChat(lead);
      for (const child of ["child-1", "child-2"].map((id) => ThreadId.make(id))) {
        yield* createChat(child, { worktreePath: `/lab/${child}`, teamBoard: true });
        yield* assign(child);
        yield* createRun(child, { status: "running" });
      }
      const threadId = ThreadId.make("outside");
      const runId = RunId.make("early");
      yield* createChat(threadId, { teamBoard: true });
      const now = yield* DateTime.now;
      const edit = (runId: RunId, fileName: string, ordinal: number) =>
        projections.apply({
          id: EventId.make(`edit-${ordinal}`),
          type: "turn-item.updated",
          threadId,
          runId,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`write-${ordinal}`),
            threadId,
            runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "file_change",
            fileName,
          },
        });
      const old = RunId.make("earlier");
      yield* createRun(threadId, { id: old, status: "completed", completedAt: now });
      yield* edit(old, beside ? "../old.ts" : "old.ts", 1);
      yield* createRun(threadId, { id: runId, status: "running", ordinal: 2 });
      // Its folder is gone again, and the project is only one folder of the repository.
      yield* edit(
        runId,
        beside
          ? dir + "/link/lib/settings.ts"
          : scenario === "relative link"
            ? "settings.ts"
            : cwd + "/settings.ts",
        2,
      );
      const notified = yield* Deferred.make<void>();
      const nextScan = yield* Deferred.make<void>();
      let looked = false;
      const { told } = yield* startRuntime({
        projections,
        onNotice: (recipient) => {
          if (recipient === "child-2") Deferred.doneUnsafe(notified, Effect.void);
        },
        projectRoot: () => cwd,
        topLevel: (folder) => (folder === cwd ? physical : folder),
        status: (folder) => {
          if (folder === cwd) {
            looked = true;
            return `? untouched.ts\0? old.ts\0? ${edited}\0`;
          }
          if (looked) Deferred.doneUnsafe(nextScan, Effect.void);
          return folder === "/lab/child-1" ? "? untouched.ts\0? old.ts\0" : `? ${edited}\0`;
        },
      });
      yield* TestClock.adjust("60 seconds");
      yield* Deferred.await(notified);
      yield* TestClock.adjust("60 seconds");
      yield* Deferred.await(nextScan);
      assert.deepStrictEqual(told, [
        `child-2: Another chat in this repo is also changing ${edited}.`,
      ]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        TeamBoardTestkit.layerProjections.pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    ),
);
