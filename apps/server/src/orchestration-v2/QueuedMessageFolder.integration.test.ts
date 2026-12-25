// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import { CommandId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import {
  ask,
  bootServer,
  createProject,
  createThread,
  jobPrompts,
  makeFaultFolder,
  userMessage,
} from "./testkit/FaultHarness.ts";

const chat = ThreadId.make("thread:moved-folder");

it.effect("a queued message's checkpoint is taken where the chat works when it starts", () =>
  Effect.gen(function* () {
    const server = yield* bootServer({
      folder: yield* makeFaultFolder,
      jobs: { busy: [{ gate: "busy" }], next: [{ say: "next" }] },
    });
    const worktreePath = NodePath.join(server.workspace, "worktree");
    NodeFS.mkdirSync(worktreePath);
    const send = Effect.fn(function* (command: Parameters<typeof server.send>[0]) {
      assert.isTrue(Exit.isSuccess(yield* server.send(command)));
      yield* server.settle(5);
    });
    const records = server.projections.getThreadRecords(chat, [
      "runs",
      "nodes",
      "checkpointScopes",
    ]);
    yield* createProject(server);
    yield* send(createThread(chat));
    yield* send(userMessage(chat, ask("busy")));
    yield* send(userMessage(chat, ask("next"), "queue"));
    yield* send({
      type: "run.interrupt",
      commandId: CommandId.make("stop"),
      threadId: chat,
      runId: (yield* records).runs[0]!.id,
      holdQueue: true,
    });
    yield* send({
      type: "thread.metadata.update",
      commandId: CommandId.make("move"),
      threadId: chat,
      worktreePath,
    });
    yield* send({ type: "queue.resume", commandId: CommandId.make("resume"), threadId: chat });
    assert.lengthOf(jobPrompts(server.world.state, "next"), 1);

    const { runs, nodes, checkpointScopes } = yield* records;
    const root = nodes.find((node) => node.id === runs[1]!.rootNodeId);
    assert.deepEqual(
      checkpointScopes
        .filter((scope) => scope.runId === runs[1]!.id)
        .map((scope) => [scope.id, scope.cwd]),
      [[root!.checkpointScopeId, worktreePath]],
    );
  }).pipe(Effect.scoped),
);
