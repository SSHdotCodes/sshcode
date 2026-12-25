// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import { CommandId, EventId, NodeId, PlanId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import * as EventSink from "./EventSink.ts";
import {
  ask,
  bootServer,
  createProject,
  createThread,
  type FaultServer,
  makeFaultFolder,
  userMessage,
} from "./testkit/FaultHarness.ts";
import { userFacingDispatchErrorMessage } from "./UserFacingErrors.ts";

const chat = ThreadId.make("thread:busy-chat");

const folderOf = (server: FaultServer, name: string) => {
  const path = NodePath.join(server.workspace, name);
  NodeFS.mkdirSync(path, { recursive: true });
  return path;
};

/** A chat with one finished turn and one that waits for the gate "mid". */
const bootBusyChat = Effect.fn(function* (worktree?: string) {
  const server = yield* bootServer({
    folder: yield* makeFaultFolder,
    jobs: {
      one: [{ say: "hello" }],
      busy: [{ gate: "mid" }, { say: "bye" }],
      next: [{ say: "next" }],
    },
  });
  yield* createProject(server);
  const worktreePath = worktree === undefined ? null : folderOf(server, worktree);
  const create = createThread(chat);
  if (create.type === "thread.create") yield* server.send({ ...create, worktreePath });
  yield* server.send(userMessage(chat, ask("one")));
  yield* server.settle(5);
  yield* server.send(userMessage(chat, ask("busy")));
  yield* server.settle(2);
  return server;
});

it.effect("a chat is marked unread while a turn runs and while its queue waits after Stop", () =>
  Effect.gen(function* () {
    const server = yield* bootBusyChat();
    const markUnread = Effect.fn(function* (id: string) {
      const sent = yield* server.send({
        type: "thread.mark-unread",
        commandId: CommandId.make(id),
        threadId: chat,
      });
      assert.isTrue(Exit.isSuccess(sent));
      const { thread, runs } = yield* server.projections.getThreadRecords(chat, ["runs"]);
      const ends = runs.flatMap((run) =>
        run.completedAt ? [DateTime.toEpochMillis(run.completedAt)] : [],
      );
      assert.equal(DateTime.toEpochMillis(thread.lastVisitedAt!), Math.max(...ends) - 1);
      return runs.map((run) => run.status);
    });

    assert.deepEqual(yield* markUnread("unread:running"), ["completed", "running"]);

    yield* server.send(userMessage(chat, ask("next"), "queue"));
    const { runs } = yield* server.projections.getThreadRecords(chat, ["runs"]);
    yield* server.send({
      type: "run.interrupt",
      commandId: CommandId.make("stop"),
      threadId: chat,
      runId: runs[1]!.id,
      holdQueue: true,
    });
    yield* server.settle(5);
    assert.deepEqual(yield* markUnread("unread:held"), ["completed", "interrupted", "queued"]);
  }).pipe(Effect.scoped),
);

it.effect.each(["the project folder", "another worktree"])(
  "a running turn is not cut by moving its chat out of its worktree, to %s",
  (target) =>
    Effect.gen(function* () {
      const server = yield* bootBusyChat("first");
      const worktreePath = target === "another worktree" ? folderOf(server, "second") : null;
      const move = (id: string) =>
        server.send({
          type: "thread.metadata.update",
          commandId: CommandId.make(id),
          threadId: chat,
          worktreePath,
        });
      const refused = yield* move("move:busy");
      yield* server.openGate("mid");
      yield* server.settle(5);
      const { runs } = yield* server.projections.getThreadRecords(chat, ["runs"]);
      assert.deepEqual(
        runs.map((run) => run.status),
        ["completed", "completed"],
      );
      assert.equal(
        Exit.isFailure(refused)
          ? userFacingDispatchErrorMessage(Cause.squash(refused.cause))
          : undefined,
        "Stop the current turn before switching worktrees.",
      );
      assert.isTrue(Exit.isSuccess(yield* move("move:idle")));
      const { thread } = yield* server.projections.getThreadRecords(chat, []);
      assert.equal(thread.worktreePath, worktreePath);
    }).pipe(Effect.scoped),
);

it.effect.each([
  ["go on", "superseded"],
  ["implement it", "completed"],
] as const)("telling a running turn to %s leaves the plan before it %s", ([, status]) =>
  Effect.gen(function* () {
    const server = yield* bootBusyChat();
    const planId = PlanId.make("plan:waiting");
    yield* Context.get(server.context, EventSink.EventSinkV2).write({
      events: [
        {
          id: EventId.make("event:plan"),
          type: "plan.updated",
          threadId: chat,
          occurredAt: yield* DateTime.now,
          payload: {
            id: planId,
            threadId: chat,
            runId: null,
            nodeId: NodeId.make("node:plan"),
            kind: "proposed_plan",
            status: "active",
            markdown: "# Plan",
          },
        },
      ],
    });
    const ready = () =>
      server.projections
        .getThreadShell(chat)
        .pipe(Effect.map((shell) => shell?.hasActionableProposedPlan));
    assert.isTrue(yield* ready());
    const steer = userMessage(chat, ask("next"), "steer");
    const sent = yield* server.send(
      status === "completed" && steer.type === "message.dispatch"
        ? { ...steer, sourcePlanRef: { threadId: chat, planId } }
        : steer,
    );
    assert.isTrue(Exit.isSuccess(sent));
    const { runs } = yield* server.projections.getThreadRecords(chat, ["runs"]);
    assert.equal(runs.length, 2, "the message joined the running turn");
    assert.equal((yield* server.projections.getPlan(chat, planId))?.status, status);
    assert.isFalse(yield* ready());
    yield* server.openGate("mid");
    yield* server.settle(5);
  }).pipe(Effect.scoped),
);
