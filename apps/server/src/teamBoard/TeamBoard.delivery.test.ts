import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { NodeId, RunId, TeamBoardError, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Deferred from "effect/Deferred";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSettings from "../serverSettings.ts";
import * as ServerConfig from "../config.ts";
import { writeAgentQualityArtifact } from "../orchestration-v2/testkit/AgentQualityRecorder.ts";

import * as TeamBoard from "./TeamBoard.ts";
import * as TeamBoardJournal from "./TeamBoardJournal.ts";
import * as TeamBoardMailbox from "./TeamBoardMailbox.ts";
import {
  emptyLedger,
  foldLedger,
  jsonBytes,
  type BoardMember,
  type BoardTeam,
  type LedgerEntry,
} from "./model.ts";

const fixture = ServerConfig.layerTest(process.cwd(), { prefix: "team-board-review4-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);
const layer = TeamBoard.layer.pipe(Layer.provideMerge(fixture));
const leadId = ThreadId.make("review-lead");
const member = (name: string): BoardMember & { readonly runId: RunId } => ({
  name,
  threadId: ThreadId.make(`review-chat-${name}`),
  taskId: NodeId.make(`review-task-${name}`),
  runId: RunId.make(`review-run-${name}`),
  cwd: `/fixture/${name}`,
  worktree: true,
});
const sol = member("Sol");
const neon = member("Neon");
const team: BoardTeam = { leadId, repo: "review-repo", members: [sol, neon] };
const postToNeon = (board: TeamBoard.TeamBoard["Service"], text: string) =>
  board.access(sol.threadId, { post: { kind: "question", to: neon.name, text } });
const readOwed = Effect.fnUntraced(function* (
  board: TeamBoard.TeamBoard["Service"],
  runId = neon.runId,
) {
  const received: string[] = [];
  for (let i = 0; i < 55; i++) {
    const next = board.reserveNotices(neon.threadId, runId);
    if (next === undefined) break;
    received.push(next.text);
    yield* next.finish(true);
  }
  return received.join("\n");
});
const readCheckpoint = Effect.gen(function* () {
  const journal = yield* TeamBoardJournal.TeamBoardJournal;
  return Object.entries((yield* journal.load(leadId)).open ?? {})[0]!;
}).pipe(Effect.provide(TeamBoardJournal.layer));

it.effect("hides archived hand-off waits and merge plans while disabled", () =>
  Effect.gen(function* () {
    const at = yield* DateTime.now;
    const stamp = DateTime.toEpochMillis(at);
    const pushId = "archived-fixture";
    const solAuthor = { name: sol.name, taskId: sol.taskId };
    const neonAuthor = { name: neon.name, taskId: neon.taskId };
    const archive = {
      type: "archive",
      push: {
        id: pushId,
        repo: team.repo,
        startedAt: stamp,
        endedAt: stamp,
        members: { [sol.taskId]: sol.name, [neon.taskId]: neon.name },
        posts: [
          {
            pushId,
            repo: team.repo,
            post: { id: "old-wait", at, author: solAuthor, kind: "wait", text: "Wait fixture" },
          },
          {
            pushId,
            repo: team.repo,
            post: {
              id: "old-finding",
              at,
              author: neonAuthor,
              kind: "finding",
              text: "Core fixture",
            },
          },
        ],
        files: [],
        overlapCount: 0,
      },
    } satisfies LedgerEntry;
    yield* Effect.flatMap(TeamBoardJournal.TeamBoardJournal, (journal) =>
      journal.append(leadId, [archive], foldLedger(emptyLedger, archive)),
    ).pipe(Effect.provide(TeamBoardJournal.layer));
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    yield* fs.writeFileString(
      `${config.stateDir}/boards/${encodeURIComponent(leadId)}.jsonl`,
      JSON.stringify([
        { ...archive, push: { ...archive.push, mergePlan: [{ author: solAuthor }] } },
      ]) + "\n",
    );

    yield* Effect.gen(function* () {
      const board = yield* TeamBoard.TeamBoard;
      const snapshot = Option.getOrThrow(
        yield* board.subscribe({ threadId: leadId, pushId, details: true }).pipe(Stream.runHead),
      );
      expect(snapshot).not.toHaveProperty("mergePlan");
      expect(snapshot.posts?.map(({ kind }) => kind)).toEqual(["finding"]);
    }).pipe(Effect.provide(TeamBoard.layer));
  }).pipe(Effect.provide(fixture)),
);

it.effect("sends a new directed note only once when a follow-up reuses the recipient chat", () =>
  Effect.gen(function* () {
    const board = yield* TeamBoard.TeamBoard;
    yield* board.updateTeam(team);
    const next = {
      ...neon,
      taskId: NodeId.make("review-task-follow-up"),
      runId: RunId.make("next"),
    };
    yield* board.updateTeam({ ...team, members: [sol, next] });
    yield* postToNeon(board, "One addressed fixture");
    const received = yield* readOwed(board, next.runId);
    expect(received.match(/One addressed fixture/gu) ?? []).toHaveLength(1);
  }).pipe(Effect.provide(layer)),
);

it.effect("does not deliver the dropped part of a capped batch", () =>
  Effect.gen(function* () {
    const board = yield* TeamBoard.TeamBoard;
    yield* board.updateTeam(team);
    yield* postToNeon(board, "Prime the batching window");
    expect(yield* readOwed(board)).toContain("Prime the batching window");
    yield* postToNeon(board, "oldest batched fixture");
    yield* postToNeon(board, "middle batched fixture");
    yield* postToNeon(board, "newest batched fixture");
    for (let i = 0; i < 48; i++) yield* board.postUser({ threadId: leadId, text: `user ${i}` });
    yield* TestClock.adjust("3 minutes");
    yield* board.tick;
    const received = yield* readOwed(board);
    expect(received).toContain("1 team board notice dropped.");
    expect(received).toContain("middle batched fixture");
    expect(received).toContain("newest batched fixture");
    expect(received).not.toContain("oldest batched fixture");
  }).pipe(Effect.provide(layer)),
);

it.effect("never hands out an expired note between daily prune passes", () =>
  Effect.gen(function* () {
    const board = yield* TeamBoard.TeamBoard;
    yield* board.updateTeam(team);
    yield* postToNeon(board, "Expires after one day");
    yield* TestClock.adjust("23 hours");
    expect(board.hasNotices(neon.threadId)).toBe(true);
    yield* TestClock.adjust("2 hours");
    expect(yield* readOwed(board)).not.toContain("Expires after one day");
  }).pipe(Effect.provide(layer)),
);

const withAppendFailure = (shouldFail: (entries: ReadonlyArray<LedgerEntry>) => boolean) =>
  Layer.effect(
    TeamBoardJournal.TeamBoardJournal,
    Effect.gen(function* () {
      const journal = yield* TeamBoardJournal.TeamBoardJournal;
      return {
        ...journal,
        append: (lead, entries, next) =>
          shouldFail(entries)
            ? Effect.fail(new TeamBoardError({ message: "Fixture append failure" }))
            : journal.append(lead, entries, next),
      } satisfies TeamBoardJournal.TeamBoardJournal["Service"];
    }),
  ).pipe(Layer.provide(TeamBoardJournal.layer));

it.effect("keeps a shipped mailbox note if interrupted between upgrade writes", () =>
  Effect.gen(function* () {
    const text = "Pending note written in the shipped mailbox format";
    yield* Effect.flatMap(TeamBoard.TeamBoard, (board) => board.updateTeam(team)).pipe(
      Effect.provide(TeamBoard.layer),
    );
    const [pushId] = yield* readCheckpoint;
    yield* Effect.gen(function* () {
      const journal = yield* TeamBoardJournal.TeamBoardJournal;
      yield* journal.saveNotices([
        {
          id: "shipped-notice",
          threadId: neon.threadId,
          runId: neon.runId,
          pushId,
          text,
          postIds: ["legacy-post"],
          at: yield* Clock.currentTimeMillis,
        },
      ]);
    }).pipe(Effect.provide(TeamBoardJournal.layer));

    const faulty = withAppendFailure((entries) => entries.some((entry) => entry.type === "open"));
    yield* Effect.flatMap(TeamBoard.TeamBoard, (board) => Effect.flip(board.updateTeam(team))).pipe(
      Effect.provide(TeamBoard.layerWithoutJournal.pipe(Layer.provide(faulty))),
    );

    yield* Effect.gen(function* () {
      const board = yield* TeamBoard.TeamBoard;
      yield* board.updateTeam(team);
      const runId = RunId.make("legacy-follow-up");
      yield* board.updateTeam({ ...team, members: [sol, { ...neon, runId }] });
      expect(yield* readOwed(board, runId)).toContain(text);
    }).pipe(Effect.provide(TeamBoard.layer));
  }).pipe(Effect.provide(fixture)),
);

it.effect("bounds the checkpoint as members rotate through the same active push", () =>
  Effect.gen(function* () {
    const board = yield* TeamBoard.TeamBoard;
    yield* board.updateTeam(team);
    const sizes: number[] = [];
    for (let i = 1; i <= 150; i++) {
      const rotating = member(`rotating-${i.toString().padStart(3, "0")}`);
      yield* board.updateTeam({ ...team, members: [sol, neon, rotating] });
      yield* board.access(sol.threadId, {
        post: { kind: "question", to: rotating.name, text: "A follow-up for your chat" },
      });
      yield* board.endRun(rotating);
      yield* board.updateTeam(team);
      if (i % 50 === 0) sizes.push(jsonBytes((yield* readCheckpoint)[1]));
    }
    expect(
      sizes[2],
      `Checkpoint bytes at 50, 100 and 150 rotations: ${sizes.join(", ")}`,
    ).toBeLessThanOrEqual(2 * sizes[0]!);
    yield* Effect.promise(() => writeAgentQualityArtifact("board-checkpoint-rotation", sizes));
  }).pipe(Effect.provide(layer)),
);

it.effect("notices queued together share a save, and none is reported before it is saved", () =>
  Effect.gen(function* () {
    const journal = yield* TeamBoardJournal.TeamBoardJournal;
    let saved = new Set<string>();
    let saves = 0;
    const saving = yield* Deferred.make<void>();
    const finishFirstSave = yield* Deferred.make<void>();
    const mailbox = yield* TeamBoardMailbox.make({
      ...journal,
      saveNotices: (entries) =>
        Effect.gen(function* () {
          saves += 1;
          yield* Deferred.succeed(saving, undefined);
          yield* Deferred.await(finishFirstSave);
          saved = new Set(entries.map((entry) => entry.id));
        }),
    });
    const enqueue = (index: number) =>
      mailbox
        .enqueue({
          id: `notice-${index}`,
          threadId: ThreadId.make(`recipient-${index}`),
          runId: neon.runId,
          at: index,
          durable: true,
          pushId: "shared-save",
          text: "Fixture notice",
        })
        .pipe(
          Effect.tap(({ saved: reported }) =>
            Effect.sync(() => {
              expect(reported).toBe(true);
              expect(saved.has(`notice-${index}`)).toBe(true);
            }),
          ),
        );
    const first = yield* Effect.forkChild(enqueue(0));
    yield* Deferred.await(saving);
    // These join while the first save runs, so they need the one after it.
    const rest = yield* Effect.forkChild(
      Effect.forEach(
        Array.from({ length: 59 }, (_, index) => index + 1),
        enqueue,
        { concurrency: "unbounded", discard: true },
      ),
      { startImmediately: true },
    );
    yield* Deferred.succeed(finishFirstSave, undefined);
    yield* Fiber.join(first);
    yield* Fiber.join(rest);
    expect(saves).toBe(2);
    expect(saved.size).toBe(60);
  }).pipe(Effect.provide(TeamBoardJournal.layer.pipe(Layer.provide(fixture)))),
);

it.effect("bounds the persisted mailbox across many retired recipient chats", () =>
  Effect.gen(function* () {
    const journal = yield* TeamBoardJournal.TeamBoardJournal;
    let saved: ReadonlyArray<TeamBoardJournal.TeamBoardNotice> = [];
    const mailbox = yield* TeamBoardMailbox.make({
      ...journal,
      saveNotices: (entries) =>
        Effect.sync(() => {
          saved = entries;
        }),
    });
    for (let i = 0; i < 520; i++) {
      yield* mailbox.enqueue({
        id: `notice-${i}`,
        threadId: ThreadId.make(`recipient-${i}`),
        runId: neon.runId,
        at: i,
        durable: true,
        pushId: "overflow-test",
        text: "Fixture notice",
      });
    }
    expect(saved).toHaveLength(512);
    expect(saved[0]?.id).toBe("notice-8");
    expect(saved.at(-1)?.id).toBe("notice-519");
    const firstRead = mailbox.droppedFor("overflow-test");
    const otherRead = mailbox.droppedFor("overflow-test");
    expect(firstRead?.count).toBe(8);
    yield* mailbox.enqueue({
      ...saved.at(-1)!,
      id: "notice-520",
      threadId: ThreadId.make("recipient-520"),
      at: 520,
    });
    yield* firstRead!.acknowledge;
    yield* otherRead!.acknowledge;
    const nextRead = mailbox.droppedFor("overflow-test");
    expect(nextRead?.count).toBe(1);
    yield* nextRead!.acknowledge;
    expect(mailbox.droppedFor("overflow-test")).toBeUndefined();
  }).pipe(Effect.provide(TeamBoardJournal.layer.pipe(Layer.provide(fixture)))),
);

it.effect("keeps an unread post across a dropped result and a restart", () =>
  Effect.gen(function* () {
    const text = "Unread after disconnect";
    yield* Effect.gen(function* () {
      const board = yield* TeamBoard.TeamBoard;
      yield* board.updateTeam(team);
      yield* postToNeon(board, text);
      const read = yield* board.access(neon.threadId, {}, () => {});
      expect(read.posts.map((post) => post.text)).toContain(text);
    }).pipe(Effect.provide(TeamBoard.layer));

    yield* Effect.gen(function* () {
      const board = yield* TeamBoard.TeamBoard;
      yield* board.updateTeam(team);
      const acknowledgements: TeamBoard.BoardReadSettlement[] = [];
      const read = yield* board.access(neon.threadId, {}, (commit) =>
        acknowledgements.push(commit),
      );
      expect(read.posts.map((post) => post.text)).toContain(text);
      yield* Effect.forEach(acknowledgements, (finish) => finish(true), { discard: true });
      expect((yield* board.access(neon.threadId, {})).posts).toEqual([]);
    }).pipe(Effect.provide(TeamBoard.layer));
  }).pipe(Effect.provide(fixture)),
);

it.effect("allows overlapping reads while only successful writes advance the cursor", () =>
  Effect.gen(function* () {
    const board = yield* TeamBoard.TeamBoard;
    yield* board.updateTeam(team);
    yield* postToNeon(board, "In flight");
    const receipts: TeamBoard.BoardReadSettlement[] = [];
    const read = () => board.access(neon.threadId, {}, (settle) => receipts.push(settle));
    expect((yield* read()).posts.map(({ text }) => text)).toEqual(["In flight"]);
    expect((yield* read()).posts.map(({ text }) => text)).toEqual(["In flight"]);
    yield* receipts[0]!(false);
    expect((yield* read()).posts.map(({ text }) => text)).toEqual(["In flight"]);
    yield* receipts[1]!(true);
    expect((yield* read()).posts).toEqual([]);
  }).pipe(Effect.provide(layer)),
);

it.effect("a failed read acknowledgement leaves later notices available", () =>
  Effect.gen(function* () {
    let fail = false;
    const faulty = withAppendFailure(
      (entries) => fail && entries.some((entry) => entry.type === "read"),
    );
    yield* Effect.gen(function* () {
      const board = yield* TeamBoard.TeamBoard;
      yield* board.updateTeam(team);
      yield* postToNeon(board, "Earlier note");
      const commits: TeamBoard.BoardReadSettlement[] = [];
      yield* board.access(neon.threadId, {}, (commit) => commits.push(commit));
      fail = true;
      yield* Effect.forEach(commits, (finish) => finish(true), { discard: true });
      fail = false;
      yield* board.postUser({ threadId: leadId, text: "Later note" });
      expect(yield* readOwed(board)).toContain("Later note");
    }).pipe(Effect.provide(TeamBoard.layerWithoutJournal.pipe(Layer.provide(faulty))));
  }).pipe(Effect.provide(fixture)),
);

it.effect("reports drops after every surviving note is steered", () =>
  Effect.gen(function* () {
    const board = yield* TeamBoard.TeamBoard;
    yield* board.updateTeam(team);
    for (let i = 0; i < 51; i++)
      yield* board.postUser({ threadId: leadId, text: `User note ${i}` });
    yield* board.tick;
    const received = yield* board.notices.pipe(
      Stream.filter(({ threadId }) => threadId === neon.threadId),
      Stream.mapEffect((notice) =>
        Effect.gen(function* () {
          const delivery = board.reserveSteer(neon.threadId, `team-board:${notice.id}`);
          if (delivery === undefined) return undefined;
          yield* delivery.finish(true);
          return notice.text;
        }),
      ),
      Stream.filter((line): line is string => line !== undefined),
      Stream.take(50),
      Stream.runCollect,
    );
    expect(received[0]).toContain("User note 1");
    expect(received.at(-1)).toContain("User note 50");
    expect(yield* readOwed(board)).toBe("1 team board notice dropped.");
  }).pipe(Effect.provide(layer)),
);

it.effect("offers a younger steer after the older batch is accepted", () =>
  Effect.gen(function* () {
    const board = yield* TeamBoard.TeamBoard;
    yield* board.updateTeam(team);
    yield* postToNeon(board, "Prime the batch window");
    yield* board.reserveNotices(neon.threadId, neon.runId)!.finish(true);
    yield* postToNeon(board, "Older scheduled note");
    yield* board.postUser({ threadId: leadId, text: "Younger immediate note" });
    yield* TestClock.adjust("2 minutes");
    yield* board.tick;
    const result = yield* board.notices.pipe(
      Stream.filter(
        ({ threadId, text }) =>
          threadId === neon.threadId &&
          (text.includes("Older scheduled") || text.includes("Younger immediate")),
      ),
      Stream.mapEffect((notice) =>
        Effect.gen(function* () {
          const receipt = board.reserveSteer(neon.threadId, `team-board:${notice.id}`);
          expect(receipt).toBeDefined();
          yield* receipt!.finish(true);
          return notice.text;
        }),
      ),
      Stream.take(2),
      Stream.runCollect,
    );
    expect(result[0]).toContain("Older scheduled note");
    expect(result[1]).toContain("Younger immediate note");
  }).pipe(Effect.provide(layer)),
);

it.effect("offers a wait wake to the recipient's current run without a tick", () =>
  Effect.gen(function* () {
    const board = yield* TeamBoard.TeamBoard;
    yield* board.updateTeam(team);
    yield* board.access(neon.threadId, { wait: { on: sol.name } });
    yield* board.endRun(neon);
    const next = { ...neon, runId: RunId.make("wait-recipient-follow-up") };
    yield* board.updateTeam({ ...team, members: [sol, next] });
    yield* board.access(sol.threadId, {
      post: { kind: "done", text: "Finished", commit: "abcdef1" },
    });
    const offered = Option.getOrThrow(
      yield* board.notices.pipe(
        Stream.filter(({ wake }) => wake === true),
        Stream.runHead,
      ),
    );
    expect(offered.runId).toBe(next.runId);
    expect(offered.attemptAt).toBeDefined();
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

it.effect("recovers a legacy wait without forwarding unscoped holder text", () =>
  Effect.gen(function* () {
    const opus = member("Opus");
    const at = yield* DateTime.now;
    const pushId = "legacy-wait-fixture";
    const rows = [
      {
        type: "open",
        id: pushId,
        push: {
          repo: team.repo,
          startedAt: DateTime.toEpochMillis(at),
          members: { [sol.taskId]: sol.name, [neon.taskId]: neon.name, [opus.taskId]: opus.name },
          waits: [
            {
              id: "legacy",
              on: sol.taskId,
              waiter: neon.taskId,
              target: { threadId: neon.threadId, runId: neon.runId },
            },
          ],
        },
      },
      {
        type: "post",
        claims: [],
        stored: {
          pushId,
          repo: team.repo,
          post: {
            id: "legacy-done",
            at,
            author: { taskId: sol.taskId, name: sol.name },
            kind: "done",
            text: "Private holder text",
            commit: "abcdef1",
          },
        },
      },
    ] satisfies LedgerEntry[];
    yield* Effect.flatMap(TeamBoardJournal.TeamBoardJournal, (journal) =>
      journal.append(leadId, rows, rows.reduce(foldLedger, emptyLedger)),
    ).pipe(Effect.provide(TeamBoardJournal.layer));
    yield* Effect.gen(function* () {
      const board = yield* TeamBoard.TeamBoard;
      yield* board.updateTeam({ ...team, members: [neon, opus] });
      const wake = Option.getOrThrow(
        yield* board.notices.pipe(
          Stream.filter(({ wake }) => wake === true),
          Stream.runHead,
        ),
      );
      expect(wake.text).toContain("Sol finished at abcdef1.");
      expect(wake.text).not.toContain("Private holder text");
    }).pipe(Effect.provide(TeamBoard.layer));
  }).pipe(
    Effect.provide(Layer.merge(fixture, ServerSettings.layerTest({ teamBoardHandOffs: true }))),
  ),
);

it.effect("rejects a delayed provider receipt from the previous run after a reoffer", () =>
  Effect.gen(function* () {
    const board = yield* TeamBoard.TeamBoard;
    yield* board.updateTeam(team);
    yield* postToNeon(board, "Follow up");
    const offer = (runId: RunId) =>
      board.notices.pipe(
        Stream.filter((notice) => notice.threadId === neon.threadId && notice.runId === runId),
        Stream.runHead,
      );
    const older = Option.getOrThrow(yield* offer(neon.runId));
    yield* board.endRun(neon);
    const next = { ...neon, runId: RunId.make("reoffered-in-new-run") };
    yield* board.updateTeam({ ...team, members: [sol, next] });
    const newer = Option.getOrThrow(yield* offer(next.runId));
    expect(newer.id).toBe(older.id);
    const messageId = `team-board:${older.id}`;
    expect(
      board.reserveSteer(neon.threadId, messageId, `${messageId}:${neon.runId}`),
    ).toBeUndefined();
    const receipt = board.reserveSteer(neon.threadId, messageId, `${messageId}:${next.runId}`);
    expect(receipt?.text).toContain("Follow up");
    yield* receipt!.finish(true);
  }).pipe(Effect.provide(layer)),
);

it.effect("takes the paths of a wait as it takes those of a claim", () =>
  Effect.gen(function* () {
    const board = yield* TeamBoard.TeamBoard;
    yield* board.updateTeam(team);
    yield* board.access(sol.threadId, {
      post: { kind: "claim", text: "Editing", files: [`${sol.cwd}/src/a.ts`] },
    });
    const result = yield* board.access(neon.threadId, {
      wait: { on: sol.name, files: [`${neon.cwd}/src/a.ts`] },
    });
    expect(result.notice).toContain("Neon waits on Sol");
  }).pipe(
    Effect.provide(
      TeamBoard.layer.pipe(
        Layer.provide(Layer.merge(fixture, ServerSettings.layerTest({ teamBoardHandOffs: true }))),
      ),
    ),
  ),
);

it.effect("records waits and hands off a commit to a later run after a restart", () =>
  Effect.gen(function* () {
    const opus = member("Opus");
    const roster = { ...team, members: [sol, neon, opus] };
    yield* Effect.gen(function* () {
      const board = yield* TeamBoard.TeamBoard;
      yield* board.updateTeam(roster);
      yield* board.access(sol.threadId, {
        post: { kind: "claim", text: "Editing", files: ["a.ts"] },
      });
      const result = yield* board.access(neon.threadId, {
        wait: { on: sol.taskId, files: ["a.ts"] },
      });
      expect(result.notice).toContain("Neon waits on Sol");
      yield* board.endRun(neon);
    }).pipe(Effect.provide(TeamBoard.layer));

    yield* Effect.gen(function* () {
      const board = yield* TeamBoard.TeamBoard;
      yield* board.updateTeam({
        ...roster,
        members: [sol, opus],
      });
      yield* board.access(sol.threadId, {
        post: { kind: "done", text: "Fixed", files: ["a.ts"], commit: "abcdef1" },
      });
      const next = {
        ...neon,
        runId: RunId.make("neon-follow-up"),
        taskId: NodeId.make("neon-follow-up-task"),
      };
      yield* board.updateTeam({ ...team, members: [sol, opus, next] });
      const receipt = board.reserveNotices(next.threadId, next.runId);
      expect(receipt?.text).toContain("Sol finished at abcdef1");
      yield* receipt!.finish(true);
      expect(board.reserveNotices(next.threadId, next.runId)).toBeUndefined();
    }).pipe(Effect.provide(TeamBoard.layer));
  }).pipe(
    Effect.provide(Layer.merge(fixture, ServerSettings.layerTest({ teamBoardHandOffs: true }))),
  ),
);

it.effect("checks prerequisites first in an archived merge plan", () =>
  Effect.gen(function* () {
    const board = yield* TeamBoard.TeamBoard;
    yield* board.updateTeam(team);
    board.registerMergeCheck((_thread, repo, commits) =>
      Effect.sync(() => {
        expect(repo).toBe(team.repo);
        expect(commits.map(({ commit }) => commit)).toEqual(["abcdef1", "abcdef2"]);
        return {
          target: "main",
          steps: [{ conflicts: new Set<string>() }, { conflicts: new Set(["both.ts"]) }],
        };
      }),
    );
    yield* board.access(neon.threadId, { wait: { on: sol.name } });
    yield* board.access(neon.threadId, {
      post: { kind: "done", text: "Second branch", commit: "abcdef2" },
    });
    yield* board.access(sol.threadId, {
      post: { kind: "done", text: "First branch", commit: "abcdef1" },
    });
    yield* board.endRun(neon);
    yield* board.endRun(sol);
    const result = yield* board.access(leadId, { plan: true });
    expect(result.notice).toBe(
      "Against main. 1. Sol abcdef1 clean 2. Neon abcdef2 conflict: both.ts",
    );
  }).pipe(
    Effect.provide(
      layer.pipe(Layer.provide(ServerSettings.layerTest({ teamBoardHandOffs: true }))),
    ),
  ),
);

it.effect("refuses wait and plan requests when handoffs are disabled", () =>
  Effect.gen(function* () {
    const board = yield* TeamBoard.TeamBoard;
    yield* board.updateTeam(team);
    board.registerMergeCheck(() => Effect.die("Disabled board must not run Git"));
    expect(
      (yield* Effect.flip(board.access(neon.threadId, { wait: { on: sol.name } }))).message,
    ).toBe("Board waits are disabled.");
    expect((yield* Effect.flip(board.access(leadId, { plan: true }))).message).toBe(
      "Board merge planning is disabled.",
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("tells the sender when a post names nobody on the board", () =>
  Effect.gen(function* () {
    const board = yield* TeamBoard.TeamBoard;
    yield* board.updateTeam(team);
    const ask = (to: string) =>
      board
        .access(sol.threadId, { post: { kind: "question", to, text: "Is the parser yours?" } })
        .pipe(Effect.map(({ notice }) => notice ?? ""));
    expect(yield* ask("Noen")).toContain("Noen");
    expect(board.reserveNotices(neon.threadId, neon.runId)).toBeUndefined();
    for (const to of [neon.name, neon.taskId, "neon", "lead", "you"])
      expect(yield* ask(to)).toBe("");
  }).pipe(Effect.provide(layer)),
);

it.effect("a wait on a sibling that took the file again is not met by its earlier done post", () =>
  Effect.gen(function* () {
    const board = yield* TeamBoard.TeamBoard;
    yield* board.updateTeam(team);
    const post = (kind: "claim" | "done", text: string, commit?: string) =>
      board.access(sol.threadId, {
        post: { kind, text, files: ["a.ts"], ...(commit ? { commit } : {}) },
      });
    yield* post("claim", "Editing");
    yield* post("done", "First part", "abcdef1");
    yield* post("claim", "Second part");
    const waiting = yield* board.access(neon.threadId, {
      wait: { on: sol.name, files: ["a.ts"] },
    });
    expect(waiting.notice).toBe("Neon waits on Sol.");
    yield* post("done", "All of it", "abcdef2");
    expect(yield* readOwed(board)).toContain("Sol finished at abcdef2");
  }).pipe(
    Effect.provide(
      layer.pipe(Layer.provide(ServerSettings.layerTest({ teamBoardHandOffs: true }))),
    ),
  ),
);

it.effect("the daily clean-up also forgets leads whose old board file it deleted", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const journal = yield* TeamBoardJournal.TeamBoardJournal;
    const day = 24 * 3_600_000;
    const now = Date.parse("2026-12-24T12:00:00.000Z");
    yield* TestClock.setTime(now);
    const ids = ["old-lead", "recent-lead", "working-lead"].map((id) => ThreadId.make(id));
    const file = (id: string) => `${stateDir}/boards/${id}.jsonl`;
    for (const id of ids) yield* journal.append(id, [{ type: "claims", claims: [] }], emptyLedger);
    for (const id of ["old-lead", "working-lead"])
      yield* fs.utimes(file(id), (now - 31 * day) / 1000, (now - 31 * day) / 1000);
    yield* fs.utimes(file("recent-lead"), now / 1000, now / 1000);
    yield* journal.sweep(new Set([ids[2]!]));
    expect(yield* fs.exists(file("old-lead"))).toBe(false);
    const index = yield* fs.readFileString(`${stateDir}/boards/catalog.json`);
    expect(Object.keys(JSON.parse(index)).sort()).toEqual(["recent-lead", "working-lead"]);
    expect(journal.isIndexed(ids[0]!)).toBe(false);
  }).pipe(Effect.provide(TeamBoardJournal.layer.pipe(Layer.provideMerge(fixture)))),
);
