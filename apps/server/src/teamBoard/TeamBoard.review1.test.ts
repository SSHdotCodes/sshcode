// Review regressions for t3/push-board-rework (board-review-1).
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { NodeId, RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSettings from "../serverSettings.ts";
import * as ServerConfig from "../config.ts";
import * as TeamBoard from "./TeamBoard.ts";
import type { BoardMember, BoardTeam } from "./model.ts";

const fixture = ServerConfig.layerTest(process.cwd(), { prefix: "team-board-review1-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);
const handOffs = TeamBoard.layer.pipe(
  Layer.provideMerge(Layer.merge(fixture, ServerSettings.layerTest({ teamBoardHandOffs: true }))),
);
const plain = TeamBoard.layer.pipe(Layer.provideMerge(fixture));
const leadId = ThreadId.make("review1-lead");
const member = (name: string): BoardMember & { readonly runId: RunId } => ({
  name,
  threadId: ThreadId.make(`review1-chat-${name}`),
  taskId: NodeId.make(`review1-task-${name}`),
  runId: RunId.make(`review1-run-${name}`),
  cwd: `/fixture/${name}`,
  worktree: true,
});
const sol = member("Sol");
const neon = member("Neon");
const team: BoardTeam = { leadId, repo: "review1-repo", members: [sol, neon] };

it.effect("lets a sibling wait back on a waiter after the first wait settled", () =>
  Effect.gen(function* () {
    const board = yield* TeamBoard.TeamBoard;
    yield* board.updateTeam(team);
    // Neon waits on Sol's API, Sol hands it off, Neon is told.
    yield* board.access(neon.threadId, { wait: { on: sol.name } });
    yield* board.access(sol.threadId, {
      post: { kind: "done", text: "API ready", commit: "abcdef1" },
    });
    const owed = board.reserveNotices(neon.threadId, neon.runId);
    expect(owed?.text).toContain("Sol finished at abcdef1");
    yield* owed!.finish(true);
    // Sol now needs Neon's client. Nothing is pending, so there is no cycle.
    const back = yield* Effect.result(board.access(sol.threadId, { wait: { on: neon.name } }));
    expect(back._tag === "Failure" ? back.failure.message : "ok").toBe("ok");
  }).pipe(Effect.provide(handOffs)),
);

it.effect("does not let settled waits fill the per-push wait limit", () =>
  Effect.gen(function* () {
    const roster = Array.from({ length: 12 }, (_, i) => member(`M${i}`));
    const board = yield* TeamBoard.TeamBoard;
    yield* board.updateTeam({ leadId, repo: team.repo, members: roster });
    for (const holder of roster)
      yield* board.access(holder.threadId, {
        post: { kind: "done", text: "Finished", commit: "abcdef1" },
      });
    // 66 acyclic pairs; every wait settles at once because its holder is done.
    let failure: string | undefined;
    for (let i = 1; i < roster.length && failure === undefined; i++)
      for (let j = 0; j < i && failure === undefined; j++) {
        const result = yield* Effect.result(
          board.access(roster[i]!.threadId, { wait: { on: roster[j]!.name } }),
        );
        if (result._tag === "Failure") failure = result.failure.message;
      }
    expect(failure).toBeUndefined();
  }).pipe(Effect.provide(handOffs)),
);

it.effect("an oversized batched note does not block later steers to the same chat", () =>
  Effect.gen(function* () {
    const board = yield* TeamBoard.TeamBoard;
    yield* board.updateTeam(team);
    const steered: string[] = [];
    const first = yield* Deferred.make<void>();
    const batched = yield* Deferred.make<void>();
    const later = yield* Deferred.make<void>();
    const collector = yield* board.notices.pipe(
      Stream.filter(({ threadId }) => threadId === neon.threadId),
      Stream.runForEach((notice) =>
        Effect.gen(function* () {
          const receipt = board.reserveSteer(neon.threadId, `team-board:${notice.id}`);
          if (receipt === undefined) return;
          steered.push(notice.text);
          yield* receipt.finish(true);
          if (notice.text.includes("Opens the batch window"))
            yield* Deferred.succeed(first, undefined);
          if (notice.text.includes("Batched A")) yield* Deferred.succeed(batched, undefined);
          if (notice.text.includes("Stop and rebase now"))
            yield* Deferred.succeed(later, undefined);
        }),
      ),
      Effect.forkChild,
    );
    const long = (label: string) => `${label} ${"x".repeat(700)}`;
    const ask = (text: string) =>
      board.access(sol.threadId, { post: { kind: "question", to: neon.name, text } });
    yield* ask("Opens the batch window");
    yield* Deferred.await(first);
    // Two long directed notes inside the window: the second no longer fits the
    // batch and is saved attach-only.
    yield* ask(long("Batched A"));
    yield* ask(long("Batched B"));
    yield* TestClock.adjust("3 minutes");
    yield* board.tick;
    yield* Deferred.await(batched);
    // Neon keeps working with native tools only, so no SSHCode tool result
    // carries the attach-only note. A later person message must still steer.
    yield* board.postUser({ threadId: leadId, text: "Stop and rebase now" });
    yield* Deferred.await(later);
    yield* Fiber.interrupt(collector);
    expect(steered.some((text) => text.includes("Batched A"))).toBe(true);
    expect(steered.some((text) => text.includes("Stop and rebase now"))).toBe(true);
  }).pipe(Effect.provide(plain)),
);

it.effect("does not deliver a younger directed note before an older one still owed", () =>
  Effect.gen(function* () {
    const board = yield* TeamBoard.TeamBoard;
    yield* board.updateTeam(team);
    const ask = (text: string) =>
      board.access(sol.threadId, { post: { kind: "question", to: neon.name, text } });
    yield* ask(`Older ${"o".repeat(1100)}`);
    // The batch window would merge a second note inside two minutes.
    yield* TestClock.adjust("3 minutes");
    yield* board.tick;
    yield* ask("Younger");
    // Two SSHCode tool calls in flight for Neon.
    const first = board.reserveNotices(neon.threadId, neon.runId);
    const second = board.reserveNotices(neon.threadId, neon.runId);
    expect(first?.text).toContain("Older");
    // The second result is written; the first connection drops.
    if (second !== undefined) yield* second.finish(true);
    yield* first!.finish(false);
    expect(second?.text ?? "").not.toContain("Younger");
  }).pipe(Effect.provide(plain)),
);

it.effect("keeps directed notes for a follow-up with handoffs off", () =>
  Effect.gen(function* () {
    yield* Effect.gen(function* () {
      const board = yield* TeamBoard.TeamBoard;
      yield* board.updateTeam(team);
      yield* board.access(sol.threadId, {
        post: { kind: "claim", text: "Edit rules", files: ["rules.ts"] },
      });
      yield* board.access(sol.threadId, {
        post: { kind: "decision", text: "Same-turn broadcast", files: ["rules.ts"] },
      });
      yield* board.access(sol.threadId, {
        post: { kind: "question", to: neon.name, text: "Old-run question" },
      });
      yield* board.endRun(neon);
    }).pipe(Effect.provide(TeamBoard.layer));
    yield* Effect.gen(function* () {
      const board = yield* TeamBoard.TeamBoard;
      const next = { ...neon, runId: RunId.make("review1-neon-follow-up") };
      yield* board.updateTeam({ ...team, members: [sol, next] });
      yield* TestClock.adjust("2 minutes");
      yield* board.tick;
      const receipt = board.reserveNotices(next.threadId, next.runId);
      expect(receipt?.text).toContain("Old-run question");
      expect(receipt?.text).not.toContain("Same-turn broadcast");
    }).pipe(Effect.provide(TeamBoard.layer));
  }).pipe(Effect.provide(fixture)),
);

it.effect("a note that went out with a prompt the agent never read is owed again", () =>
  Effect.gen(function* () {
    const board = yield* TeamBoard.TeamBoard;
    yield* board.updateTeam(team);
    const ask = (text: string) =>
      board.access(sol.threadId, { post: { kind: "question", to: neon.name, text } });
    yield* ask("First question");
    const receipt = board.reserveNotices(neon.threadId, neon.runId)!;
    expect(receipt.text).toContain("First question");
    yield* receipt.finish(true);
    yield* ask("Second question");
    yield* receipt.takeBack;
    yield* board.endRun(neon);
    const next = { ...neon, runId: RunId.make("review1-after-drop") };
    yield* board.updateTeam({ ...team, members: [sol, next] });
    // The second question came inside the first one's batch window.
    yield* TestClock.adjust("2 minutes");
    yield* board.tick;
    let told = "";
    for (;;) {
      const owed = board.reserveNotices(next.threadId, next.runId);
      if (owed === undefined) break;
      told += `${owed.text}\n`;
      yield* owed.finish(true);
    }
    expect(told).toMatch(/First question[^]*Second question/u);
    expect(told.match(/First question/gu)).toHaveLength(1);
  }).pipe(Effect.provide(plain)),
);

it.effect("a note taken back before its prompt was accepted stays owed", () =>
  Effect.gen(function* () {
    const board = yield* TeamBoard.TeamBoard;
    yield* board.updateTeam(team);
    yield* board.access(sol.threadId, {
      post: { kind: "question", to: neon.name, text: "Early question" },
    });
    const receipt = board.reserveNotices(neon.threadId, neon.runId)!;
    yield* receipt.takeBack;
    yield* receipt.finish(true);
    expect(board.reserveNotices(neon.threadId, neon.runId)?.text).toContain("Early question");
  }).pipe(Effect.provide(plain)),
);

it.effect("carries only the newest three notes, including a person note sent while idle", () =>
  Effect.gen(function* () {
    const board = yield* TeamBoard.TeamBoard;
    yield* board.updateTeam(team);
    for (const text of ["Oldest", "Next oldest", "Third newest", "Second newest"])
      yield* board.postUser({ threadId: leadId, text });
    yield* board.endRun(neon);
    yield* board.postUser({ threadId: leadId, text: "Newest while idle" });
    const followUp = { ...neon, runId: RunId.make("carry-next") };
    yield* board.updateTeam({ ...team, members: [sol, followUp] });
    const receipt = board.reserveNotices(followUp.threadId, followUp.runId);
    expect(receipt?.notices.map(({ text }) => text.replace(/^.*board: /u, ""))).toEqual([
      "Third newest",
      "Second newest",
      "Newest while idle",
    ]);
    yield* receipt!.finish(true);
    expect(board.reserveNotices(followUp.threadId, followUp.runId)).toBeUndefined();
    expect((yield* board.access(leadId, {})).notice).toContain(
      "2 notices dropped at the mailbox limit.",
    );
  }).pipe(Effect.provide(plain)),
);

it.effect("offers one steer per run during an hour without acceptance", () =>
  Effect.gen(function* () {
    const board = yield* TeamBoard.TeamBoard;
    yield* board.updateTeam(team);
    const offers: string[] = [];
    const collector = yield* board.notices.pipe(
      Stream.filter(({ threadId }) => threadId === neon.threadId),
      Stream.runForEach(({ id }) =>
        Effect.sync(() => {
          offers.push(id);
        }),
      ),
      Effect.forkChild,
    );
    yield* board.access(sol.threadId, {
      post: { kind: "question", to: neon.name, text: "Pending" },
    });
    for (let i = 0; i < 30; i++) {
      yield* TestClock.adjust("2 minutes");
      yield* board.tick;
    }
    yield* Fiber.interrupt(collector);
    expect(offers).toHaveLength(1);
    expect(board.reserveNotices(neon.threadId, neon.runId)?.text).toContain("Pending");
  }).pipe(Effect.provide(plain)),
);

it.effect("shows waits to their participants and lead, who can each cancel", () =>
  Effect.gen(function* () {
    const board = yield* TeamBoard.TeamBoard;
    const opus = member("Opus");
    yield* board.updateTeam({ ...team, members: [sol, neon, opus] });
    yield* board.access(neon.threadId, { wait: { on: sol.name } });
    for (const threadId of [sol.threadId, neon.threadId, leadId])
      expect((yield* board.access(threadId, {})).notice).toContain("Neon → Sol");
    expect((yield* board.access(opus.threadId, {})).notice).not.toContain("Neon → Sol");
    expect(
      (yield* board.access(neon.threadId, { wait: { on: sol.name, cancel: true } })).notice,
    ).toBe("Wait cancelled.");
    yield* board.access(leadId, { wait: { on: sol.name, for: neon.name } });
    expect(
      (yield* board.access(leadId, { wait: { on: sol.name, for: neon.name, cancel: true } }))
        .notice,
    ).toBe("Wait cancelled.");
    expect((yield* board.access(leadId, {})).notice).not.toContain("Neon → Sol");
  }).pipe(Effect.provide(handOffs)),
);

it.effect("keeps an idle waiter's wake after the holder closes the push", () =>
  Effect.gen(function* () {
    const board = yield* TeamBoard.TeamBoard;
    yield* board.updateTeam(team);
    yield* board.access(neon.threadId, { wait: { on: sol.name } });
    yield* board.endRun(neon);
    yield* board.endRun(sol);
    expect(board.available(leadId)).toBe(false);
    const offered = yield* board.notices.pipe(
      Stream.filter(({ wake }) => wake === true),
      Stream.runHead,
    );
    const wake = offered._tag === "Some" ? offered.value : undefined;
    expect(wake?.threadId).toBe(neon.threadId);
    const receipt = yield* board.reserveWake(wake!);
    expect(receipt?.text).toContain("Sol stopped");
    yield* receipt!.finish(false);
    const retry = yield* board.reserveWake(wake!);
    expect(retry?.text).toBe(receipt?.text);
    yield* retry!.finish(true);
    expect(yield* board.reserveWake(wake!)).toBeUndefined();
  }).pipe(Effect.provide(handOffs)),
);

it.effect("reports stale and omitted handoffs in the merge check receipt", () =>
  Effect.gen(function* () {
    const board = yield* TeamBoard.TeamBoard;
    const roster = Array.from({ length: 13 }, (_, i) => member(`M${i}`));
    yield* board.updateTeam({ ...team, members: roster });
    for (const [i, holder] of roster.entries())
      yield* board.access(holder.threadId, {
        post: { kind: "done", text: "Finished", commit: `abcdef${i.toString(16)}` },
      });
    board.registerMergeCheck((lead, _repo, heads) =>
      Effect.sync(() => {
        expect(lead).toBe(leadId);
        expect(heads).toHaveLength(12);
        expect(heads[0]?.threadId).toBe(roster[1]?.threadId);
        return { target: "main", steps: [{ staleTip: "12345678abcdef" }] };
      }),
    );
    const result = yield* board.access(leadId, { plan: true });
    expect(result.notice).toContain("Against main. 1 earlier handoffs unchecked.");
    expect(result.notice).toContain("M1 abcdef1 stale (tip 12345678); unchecked");
    expect(result.notice).toContain("M2 abcdef2 unchecked");
  }).pipe(Effect.provide(handOffs)),
);
