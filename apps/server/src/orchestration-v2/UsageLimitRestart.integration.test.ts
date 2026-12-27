import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import {
  ask,
  bootServer,
  createProject,
  createThread,
  makeFaultFolder,
  userMessage,
} from "./testkit/FaultHarness.ts";

it.effect.each([true, false])(
  "a limit resets while the server is down before its next check (auto-resume was %s)",
  (autoResumeLimitedThreads) =>
    Effect.gen(function* () {
      const chat = ThreadId.make("thread:limit");
      const options = {
        folder: yield* makeFaultFolder,
        jobs: { one: [{ limit: 1 }, { say: "finished" }] },
      };
      const server = yield* bootServer({ ...options, settings: { autoResumeLimitedThreads } });
      yield* createProject(server);
      yield* server.send(createThread(chat));
      yield* server.send(userMessage(chat, ask("one")));
      yield* server.settle(2);
      const stopped = yield* server.projections.getThreadRecords(chat, ["runs"]);
      assert.equal(stopped.runs[0]?.status, "failed");
      const from = yield* server.kill;
      yield* TestClock.adjust("2 minutes");
      const restarted = yield* bootServer({
        ...options,
        from,
        settings: { autoResumeLimitedThreads: true },
      });
      yield* restarted.settle(20);
      const { runs } = yield* restarted.projections.getThreadRecords(chat, ["runs"]);
      assert.deepEqual(
        runs.map((run) => run.status),
        autoResumeLimitedThreads ? ["failed", "completed"] : ["failed"],
      );
    }).pipe(Effect.scoped),
);
