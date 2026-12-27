import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as Layer from "effect/Layer";
import type * as Acp from "effect-acp/compat";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import { hermesAcpPresentation } from "./hermesAcp.ts";

const harness = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped();
  yield* fs.makeDirectory(home + "/logs");
  const log = home + "/logs/errors.log";
  yield* fs.writeFileString(log, "");
  let reads = 0;
  const flavor = hermesAcpPresentation(
    { agentId: "hermes" },
    {
      environment: { HERMES_HOME: home },
      path: yield* Path.Path,
      fileSystem: {
        ...fs,
        stat: (file) =>
          Effect.suspend(() => {
            reads++;
            return fs.stat(file);
          }),
      },
    },
  );
  const start = Effect.fnUntraced(function* (sessionId: string, launchText?: string) {
    const runtimeScope = yield* Scope.fork(yield* Scope.Scope);
    const reports: string[] = [];
    let prompt = true;
    let generation = 1;
    const failureSeen = yield* Deferred.make<void>();
    let handle!: (n: Acp.SessionNotification) => Effect.Effect<void>;
    const retry = yield* Deferred.make<void>();
    const runtime = yield* AcpSessionRuntime.AcpSessionRuntime.pipe(
      Effect.provide(
        Layer.mock(AcpSessionRuntime.AcpSessionRuntime)({
          processContainment: "none",
          forkInRuntime: (work) => Effect.forkIn(work, runtimeScope).pipe(Effect.asVoid),
          isPromptActive: Effect.sync(() => prompt),
          promptGeneration: () => generation,
          handleSessionUpdate: (handler) => {
            handle = (notice) => handler(notice).pipe(Effect.orDie);
            return Effect.void;
          },
        }),
      ),
    );
    yield* flavor.registerExtensions!({
      runtime,
      reportForegroundWork: ({ state, failure }) =>
        Effect.gen(function* () {
          reports.push(failure?.message ?? state);
          if (failure) yield* Deferred.succeed(failureSeen, undefined);
        }),
      reportProviderRetry: () =>
        Effect.sync(() => void reports.push("retry")).pipe(
          Effect.andThen(Deferred.succeed(retry, undefined)),
          Effect.asVoid,
        ),
    });
    const say = (text: string) =>
      handle({
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: "reply",
          content: { type: "text", text },
        },
      });
    const launch = (sessionId: string, toolCallId: string, text = "Background process started") =>
      handle({
        sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId,
          title: text.startsWith("Delegation") ? "delegate_task" : "terminal",
          status: "completed",
          content: [{ type: "content", content: { type: "text", text } }],
        },
      });
    yield* launch(sessionId, "call", launchText);
    return {
      launch,
      reports,
      failed: Deferred.await(failureSeen),
      startPrompt: () => {
        generation++;
        prompt = true;
      },
      say,
      retry: Deferred.await(retry),
      endPrompt: () => {
        prompt = false;
      },
      close: Scope.close(runtimeScope, Exit.void),
      die: Scope.close(runtimeScope, Exit.fail("exit")),
    };
  });
  return { fs, log, reads: () => reads, start };
});

it.effect("keeps Hermes prompts, background replies and log readers with their own runtime", () =>
  Effect.gen(function* () {
    const { fs, log, reads, start } = yield* harness;
    const first = yield* start("one");
    const second = yield* start("two");
    second.endPrompt();
    yield* first.say("Foreground");
    yield* second.say("Provider said: Bad input\nYour request was not processed.");
    expect(first.reports).toEqual([]);
    expect(second.reports).toEqual(["running"]);
    yield* first.close;
    yield* TestClock.adjust("3 seconds");
    expect(second.reports).toEqual(["running", "Bad input"]);
    yield* second.die;
    const before = reads();
    yield* TestClock.adjust("6 seconds");
    expect(reads()).toBe(before);

    const restarted = yield* start("two");
    restarted.endPrompt();
    yield* fs.writeFileString(
      log,
      "2026-12-26 13:22:20,717 WARNING [two] agent: Retrying API call in 2s\n",
    );
    yield* TestClock.adjust("2 seconds");
    yield* restarted.retry;
    expect(restarted.reports).toEqual(["running", "retry"]);
    yield* restarted.say("It worked.");
    yield* TestClock.adjust("3 seconds");
    expect(restarted.reports).toEqual(["running", "retry", "idle"]);
    expect(second.reports).toEqual(["running", "Bad input"]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each(["silent", "retry", "user", "brief user", "switch", "idle", "overlap"] as const)(
  "Hermes follows only outstanding work in the current session (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const { fs, log, reads, start } = yield* harness;
      const agent = yield* start("one");
      if (scenario === "switch") yield* agent.launch("two", "call");
      if (scenario === "overlap") yield* agent.launch("one", "second");
      agent.endPrompt();
      if (scenario === "retry" || scenario === "user" || scenario === "brief user") {
        yield* fs.writeFileString(
          log,
          "2026-01-01 00:00:00,000 WARNING [one] agent: Retrying API call in 1s\n",
        );
        yield* TestClock.adjust("2 seconds");
        yield* agent.retry;
        expect(agent.reports).toEqual(["running", "retry"]);
        agent.reports.length = 0;
      }
      if (scenario === "user" || scenario === "brief user") {
        agent.startPrompt();
        if (scenario === "user") yield* agent.say("Another answer");
        agent.endPrompt();
        yield* TestClock.adjust("121 seconds");
        expect(agent.reports).toEqual([]);
      } else {
        if (scenario === "idle" || scenario === "overlap") {
          yield* agent.say("Done.");
          yield* TestClock.adjust("3 seconds");
          expect(agent.reports).toEqual(["running", "idle"]);
          agent.reports.length = 0;
        }
        if (scenario !== "idle") {
          yield* fs.writeFileString(
            log,
            "2026-01-01 00:00:01,000 ERROR [one] agent: Non-retryable client error: HTTP 400\n" +
              "2026-01-01 00:00:01,000 ERROR [two] agent: Non-retryable client error: HTTP 401\n",
            { flag: "a" },
          );
          yield* TestClock.adjust("2 seconds");
          yield* agent.failed;
          expect(agent.reports).toEqual([scenario === "switch" ? "HTTP 401" : "HTTP 400"]);
        }
      }
      const settled = reads();
      yield* TestClock.adjust("10 seconds");
      expect(reads()).toBe(settled);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([
  "Delegation failed: No model.",
  "Background process started\n- **notify_on_complete:** False",
])("Hermes skips the log without an expected answer (%s)", (result) =>
  Effect.gen(function* () {
    const { start, reads } = yield* harness;
    const agent = yield* start("one", result);
    agent.endPrompt();
    yield* TestClock.adjust("10 seconds");
    expect(reads()).toBe(0);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
