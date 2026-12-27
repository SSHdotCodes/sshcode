import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import {
  ask,
  bootServer,
  createProject,
  createThread,
  makeFaultFolder,
  userMessage,
} from "../orchestration-v2/testkit/FaultHarness.ts";
import * as NeedsYou from "./NeedsYou.ts";
import { makeNeedsYouTracker, NeedsYouTracker } from "./NeedsYouTracker.ts";

it.effect("a restart limit stays in Overview after the next restart until the chat continues", () =>
  Effect.gen(function* () {
    const chat = ThreadId.make("thread:restart-limit");
    const boot = {
      folder: yield* makeFaultFolder,
      jobs: { one: [{ gate: "one" }], two: [{ say: "done" }] },
    };
    let server = yield* bootServer(boot);
    yield* createProject(server);
    yield* server.send(createThread(chat));
    yield* server.send(userMessage(chat, ask("one")));
    yield* server.settle(5);
    for (let cut = 0; cut < 4; cut++) {
      server = yield* bootServer({ ...boot, from: yield* server.kill });
      yield* server.settle(5);
    }
    const stops = (tracker: ReturnType<typeof makeNeedsYouTracker>) =>
      Effect.gen(function* () {
        const { items } = yield* (yield* NeedsYou.make).list({});
        return items.filter((item) => item.kind === "restart-stopped");
      }).pipe(
        Effect.provideService(SqlClient.SqlClient, server.sql),
        Effect.provideService(NeedsYouTracker, tracker),
      );
    const before = yield* stops(yield* NeedsYouTracker);
    assert.equal(before[0]?.reason, "limit");
    server = yield* bootServer({ ...boot, from: yield* server.kill });
    yield* server.settle(5);
    assert.deepEqual(yield* stops(makeNeedsYouTracker()), before);
    yield* server.send(userMessage(chat, ask("two")));
    yield* server.settle(5);
    assert.deepEqual(yield* stops(makeNeedsYouTracker()), []);
  }).pipe(Effect.scoped, Effect.provideService(NeedsYouTracker, makeNeedsYouTracker())),
);
