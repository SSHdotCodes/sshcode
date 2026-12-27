import { assert, it } from "@effect/vitest";
import {
  type GitActionProgressEvent,
  GitManagerError,
  type GitRunStackedActionInput,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as GitActionRuns from "./GitActionRuns.ts";

const request = (actionId: string, cwd = "/repo"): GitRunStackedActionInput => ({
  actionId,
  cwd,
  action: "commit_push_pr",
});

/** An action that says it started, waits for `gate`, then says it is pushing. */
const slowAction = Effect.gen(function* () {
  const started = yield* Deferred.make<void>();
  const gate = yield* Deferred.make<void>();
  const seen = { runs: 0, finished: 0, stopped: 0 };
  const event = (label: string): GitActionProgressEvent => ({
    actionId: "from the action",
    cwd: "/repo",
    action: "commit_push_pr",
    kind: "phase_started",
    phase: "commit",
    label,
  });
  const work = (publish: (event: GitActionProgressEvent) => Effect.Effect<void>) =>
    Effect.gen(function* () {
      seen.runs += 1;
      yield* publish(event("Committing..."));
      yield* Deferred.succeed(started, undefined);
      yield* Deferred.await(gate);
      yield* publish(event("Pushing..."));
      seen.finished += 1;
    }).pipe(Effect.onInterrupt(() => Effect.sync(() => (seen.stopped += 1))));
  return { work, started, finish: Deferred.succeed(gate, undefined), seen };
});

const labels = (events: ReadonlyArray<GitActionProgressEvent>) =>
  events.map((event) => `${event.actionId} ${event.kind === "phase_started" ? event.label : ""}`);

it.effect("an action goes on when its window leaves, and answers it when it is back", () =>
  Effect.gen(function* () {
    const runs = yield* GitActionRuns.make;
    const { work, started, finish, seen } = yield* slowAction;
    const window = yield* runs
      .follow(request("one"), work)
      .pipe(Stream.runCollect, Effect.forkChild);
    yield* Deferred.await(started);
    yield* Fiber.interrupt(window);
    assert.deepStrictEqual(seen, { runs: 1, finished: 0, stopped: 0 });

    const back = yield* runs
      .follow({ ...request("one"), resume: true }, work)
      .pipe(Stream.runCollect, Effect.forkChild);
    yield* finish;
    assert.deepStrictEqual(labels(yield* Fiber.join(back)), [
      "one Committing...",
      "one Pushing...",
    ]);
    // Also once it is over, and without running it again.
    assert.deepStrictEqual(
      labels(yield* runs.follow(request("one"), work).pipe(Stream.runCollect)),
      ["one Committing...", "one Pushing..."],
    );
    assert.deepStrictEqual(seen, { runs: 1, finished: 1, stopped: 0 });
  }).pipe(Effect.scoped),
);

it.effect("the same request joins the running action, another one in the folder waits", () =>
  Effect.gen(function* () {
    const runs = yield* GitActionRuns.make;
    const first = yield* slowAction;
    const other = yield* slowAction;
    const elsewhere = yield* slowAction;
    const window = yield* runs
      .follow(request("one"), first.work)
      .pipe(Stream.runCollect, Effect.forkChild);
    yield* Deferred.await(first.started);
    const reloaded = yield* runs
      .follow(request("two"), first.work)
      .pipe(Stream.runCollect, Effect.forkChild);
    const waiting = yield* runs
      .follow({ ...request("three"), commitMessage: "Mine" }, other.work)
      .pipe(Stream.runCollect, Effect.forkChild);
    yield* runs
      .follow(request("four", "/other"), elsewhere.work)
      .pipe(Stream.runCollect, Effect.forkChild);
    yield* Deferred.await(elsewhere.started);
    assert.equal(other.seen.runs, 0);

    yield* first.finish;
    assert.deepStrictEqual(labels(yield* Fiber.join(window)), [
      "one Committing...",
      "one Pushing...",
    ]);
    assert.deepStrictEqual(labels(yield* Fiber.join(reloaded)), [
      "two Committing...",
      "two Pushing...",
    ]);
    assert.equal(first.seen.runs, 1);
    yield* other.finish;
    yield* Fiber.join(waiting);
    assert.equal(other.seen.finished, 1);
  }).pipe(Effect.scoped),
);

it.effect("a second window can reconnect to the Git action it joined", () =>
  Effect.gen(function* () {
    const runs = yield* GitActionRuns.make;
    const { work, started, finish, seen } = yield* slowAction;
    const first = yield* runs.follow(request("one"), work).pipe(Stream.runDrain, Effect.forkChild);
    yield* Deferred.await(started);
    // The second window loses the connection after seeing the first event.
    yield* runs.follow(request("two"), work).pipe(Stream.runHead);
    yield* finish;
    yield* Fiber.join(first);

    const resume = runs.follow({ ...request("two"), resume: true }, work).pipe(Stream.runCollect);
    assert.deepStrictEqual(labels(yield* resume), ["two Committing...", "two Pushing..."]);
    yield* runs.follow(request("two"), work).pipe(Stream.runDrain);
    yield* TestClock.adjust("61 minutes");
    assert.include((yield* Effect.flip(resume)).message, "no longer knows this action");
    assert.equal(seen.runs, 1);
  }).pipe(Effect.scoped),
);

it.effect("every follower gets the action's own error", () =>
  Effect.gen(function* () {
    const runs = yield* GitActionRuns.make;
    const refused = new GitManagerError({ operation: "push", cwd: "/repo", detail: "Refused." });
    const work = () => Effect.fail(refused);
    const exit = yield* runs.follow(request("one"), work).pipe(Stream.runDrain, Effect.exit);
    assert.deepStrictEqual(exit, Exit.fail(refused));
    const later = yield* runs.follow(request("one"), work).pipe(Stream.runDrain, Effect.exit);
    assert.deepStrictEqual(later, Exit.fail(refused));
  }).pipe(Effect.scoped),
);

it.effect("an action nobody comes back to ends, so its folder is free again", () =>
  Effect.gen(function* () {
    const runs = yield* GitActionRuns.make;
    const hung = yield* slowAction;
    const leave = Effect.fnUntraced(function* () {
      const window = yield* runs
        .follow(request("one"), hung.work)
        .pipe(Stream.runCollect, Effect.forkChild);
      yield* Deferred.await(hung.started);
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(window);
    });
    yield* leave();
    yield* TestClock.adjust("10 minutes");
    // Somebody is watching again when the first grace period would have ended.
    const watching = yield* runs
      .follow(request("one"), hung.work)
      .pipe(Stream.runCollect, Effect.forkChild);
    yield* TestClock.adjust("10 minutes");
    assert.equal(hung.seen.stopped, 0);
    yield* Fiber.interrupt(watching);
    yield* TestClock.adjust("15 minutes");
    assert.deepStrictEqual(hung.seen, { runs: 1, finished: 0, stopped: 1 });

    const next = yield* slowAction;
    yield* next.finish;
    yield* runs.follow(request("two"), next.work).pipe(Stream.runDrain);
    assert.equal(next.seen.finished, 1);
  }).pipe(Effect.scoped),
);

it.effect("reconnecting starts the grace period over on the next disconnect", () =>
  Effect.gen(function* () {
    const runs = yield* GitActionRuns.make;
    const { work, seen } = yield* slowAction;
    const leave = runs.follow(request("one"), work).pipe(Stream.runHead);
    yield* leave;
    yield* TestClock.adjust("14 minutes");
    yield* leave;
    yield* TestClock.adjust("2 minutes");
    assert.equal(seen.stopped, 0);
    yield* TestClock.adjust("13 minutes");
    assert.deepStrictEqual(seen, { runs: 1, finished: 0, stopped: 1 });
  }).pipe(Effect.scoped),
);

it.effect("a window that asks for a forgotten action is told so, and nothing runs again", () =>
  Effect.gen(function* () {
    const runs = yield* GitActionRuns.make;
    const { work, seen } = yield* slowAction;
    const error = yield* runs
      .follow({ ...request("one"), resume: true }, work)
      .pipe(Stream.runDrain, Effect.flip);
    assert.include(error.message, "no longer knows this action");
    assert.equal(seen.runs, 0);
  }).pipe(Effect.scoped),
);
