import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as TestClock from "effect/testing/TestClock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as AcpSchema from "effect-acp/compat";

import { kimiToolInput, parseKimiWireOutcome, registerKimiTurns } from "./kimiAcp.ts";

// The updates of one command in Kimi Code 2.11, recorded from the real program.
const text = (value: string) => [
  { type: "content" as const, content: { type: "text" as const, text: value } },
];
const read = (update: AcpSchema.SessionNotification["update"]) =>
  kimiToolInput({ sessionId: "session-1", update }).update;

describe("kimiToolInput", () => {
  it("reads a command from the growing text once it is complete, never as output", () => {
    const first = { sessionUpdate: "tool_call", toolCallId: "0:call_1", title: "Bash" } as const;
    expect(
      read({ ...first, kind: "execute", status: "pending", content: text('{"command": "ls') }),
    ).toEqual({ ...first, kind: "execute", status: "pending" });
    const more = { sessionUpdate: "tool_call_update", toolCallId: "0:call_1" } as const;
    expect(
      read({ ...more, status: "in_progress", content: text('{"command": "ls {a,b}') }),
    ).toEqual({ ...more, status: "in_progress" });
    expect(
      read({ ...more, status: "in_progress", content: text('{"command": "ls {a,b}"}') }),
    ).toEqual({ ...more, status: "in_progress", rawInput: { command: "ls {a,b}" } });
  });

  it("keeps the input Kimi names itself, and the change it wants to make", () => {
    const rawInput = { path: "a.txt", old_string: "a", new_string: "b" };
    const diff = { type: "diff" as const, path: "/w/a.txt", oldText: "a", newText: "b" };
    const update = {
      sessionUpdate: "tool_call_update",
      toolCallId: "0:call_2",
      title: "Editing a.txt",
      status: "in_progress",
      rawInput,
    } as const;
    expect(read({ ...update, content: [diff, ...text(JSON.stringify(rawInput))] })).toEqual({
      ...update,
      content: [diff],
    });
  });

  it("leaves live output and results alone", () => {
    const update = { sessionUpdate: "tool_call_update", toolCallId: "0:call_1" } as const;
    const output = { ...update, content: text('{"looks": "like input"}') };
    const result = { ...output, status: "completed" } as const;
    expect(read(output)).toBe(output);
    expect(read(result)).toBe(result);
  });
});

describe("parseKimiWireOutcome and registerKimiTurns", () => {
  it("extracts failed goal round errors and paused goal status from wire.jsonl", () => {
    const outcome = parseKimiWireOutcome(
      [
        JSON.stringify({
          type: "turn.ended",
          turnId: 1,
          reason: "failed",
          error: { code: "provider.api_error", message: "Bad request on goal round" },
        }),
        JSON.stringify({
          type: "goal.update",
          status: "paused",
          reason: "Paused after provider API error: Bad request on goal round",
        }),
      ],
      { objective: "Write b.txt", status: "active" },
    );
    expect(outcome.failure?.message).toBe("Bad request on goal round");
    expect(outcome.goal).toEqual({ objective: "Write b.txt", status: "paused" });
  });

  it.live(
    "reports CreateGoal/UpdateGoal cards and surfaces failed goal rounds from wire.jsonl",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "kimi-goal-" });
        const sessionId = "session_test_goal";
        const wireDir = path.join(home, "sessions", "wd_test", sessionId, "agents", "main");
        yield* fs.makeDirectory(wireDir, { recursive: true });
        const wireFile = path.join(wireDir, "wire.jsonl");
        yield* fs.writeFileString(wireFile, "");

        const scope = yield* Effect.scope;
        let handler: ((n: AcpSchema.SessionNotification) => Effect.Effect<void>) | undefined;
        const goals: Array<unknown> = [];
        const foreground: Array<unknown> = [];
        yield* registerKimiTurns(
          {
            runtime: {
              forkInRuntime: (work: Effect.Effect<void>) =>
                Effect.forkIn(work, scope).pipe(Effect.asVoid),
              handleSessionUpdate: (
                fn: (n: AcpSchema.SessionNotification) => Effect.Effect<void>,
              ) =>
                Effect.sync(() => {
                  handler = fn;
                }),
            } as never,
            reportGoal: (notice: unknown) => Effect.sync(() => void goals.push(notice)),
            reportForegroundWork: (notice: unknown) =>
              Effect.sync(() => void foreground.push(notice)),
            reportNotice: () => Effect.void,
          } as never,
          { environment: { KIMI_CODE_HOME: home }, fileSystem: fs, path },
        );

        yield* handler!({
          sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "0:goal_1",
            title: "CreateGoal",
            kind: "other",
            status: "pending",
          },
        });
        yield* handler!({
          sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "0:goal_1",
            status: "completed",
            content: text(JSON.stringify({ goal: { objective: "Write b.txt", status: "active" } })),
          },
        });
        yield* handler!({
          sessionId,
          update: { sessionUpdate: "usage_update", used: 100, size: 1000 },
        });

        // Goal round 1 starts a command, then fails on wire.jsonl before usage_update.
        yield* handler!({
          sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "1:bash_1",
            title: "Bash",
            kind: "execute",
            status: "in_progress",
          },
        });
        yield* fs.writeFileString(
          wireFile,
          [
            JSON.stringify({
              type: "turn.ended",
              reason: "failed",
              error: { code: "provider.api_error", message: "Server 500 on goal round" },
            }),
            JSON.stringify({
              type: "goal.update",
              status: "paused",
              reason: "Paused after provider API error: Server 500 on goal round",
            }),
          ].join("\n") + "\n",
        );
        yield* handler!({
          sessionId,
          update: { sessionUpdate: "usage_update", used: 120, size: 1000 },
        });

        expect(goals).toEqual([
          { sessionId, goal: { objective: "Write b.txt", status: "active" } },
          { sessionId, goal: { objective: "Write b.txt", status: "paused" } },
        ]);
        const lastFg = foreground.at(-1) as { state?: string; failure?: { message?: string } };
        expect(lastFg.state).toBe("idle");
        expect(lastFg.failure?.message).toBe("Server 500 on goal round");
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});

it.effect.each(["no goal", "missing folder", "late failure"] as const)(
  "Kimi does not block ACP updates or rescan sessions (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const sessionId = "session_fixture";
      const dir = path.join(home, "sessions", "wd_1", sessionId, "agents", "main");
      const wire = path.join(dir, "wire.jsonl");
      const error =
        JSON.stringify({
          type: "turn.ended",
          reason: "failed",
          error: { message: "Old failure" },
        }) + "\n";
      if (scenario === "late failure") {
        yield* fs.makeDirectory(dir, { recursive: true });
        yield* fs.writeFileString(wire, error.repeat(4000));
      }
      const scope = yield* Effect.scope;
      let scans = 0;
      let update!: (update: AcpSchema.SessionUpdate) => Effect.Effect<void>;
      const reports: string[] = [];
      const failed = yield* Deferred.make<void>();
      yield* registerKimiTurns(
        {
          runtime: {
            handleSessionUpdate: (
              handler: (n: AcpSchema.SessionNotification) => Effect.Effect<void>,
            ) => {
              update = (update) => handler({ sessionId, update });
              return Effect.void;
            },
            forkInRuntime: (work: Effect.Effect<void>) =>
              Effect.forkIn(work, scope).pipe(Effect.asVoid),
          },
          reportGoal: () => Effect.void,
          reportNotice: () => Effect.void,
          reportForegroundWork: ({
            state,
            failure,
          }: {
            state: string;
            failure?: { message: string };
          }) =>
            Effect.gen(function* () {
              reports.push(failure?.message ?? state);
              if (failure) yield* Deferred.succeed(failed, undefined);
            }),
        } as never,
        {
          environment: { KIMI_CODE_HOME: home },
          path,
          fileSystem: {
            ...fs,
            readDirectory: (directory) => {
              scans++;
              return fs.readDirectory(directory);
            },
          },
        },
      );
      const say = {
        sessionUpdate: "agent_message_chunk",
        messageId: "1",
        content: { type: "text", text: "ok" },
      } as const;
      const usage = { sessionUpdate: "usage_update", used: 1, size: 100 } as const;
      yield* update(say);
      if (scenario !== "no goal")
        yield* update({
          sessionUpdate: "tool_call",
          toolCallId: "create",
          title: "CreateGoal",
          status: "completed",
          rawOutput: JSON.stringify({ goal: { objective: "Go", status: "active" } }),
        });
      // The handler must return before we advance the clock for Kimi's late flush.
      yield* update(usage);
      yield* update(say);
      yield* update(usage);
      expect(scans).toBe(scenario === "no goal" ? 0 : 1);
      if (scenario === "late failure") {
        yield* fs.writeFileString(wire, error.replace("Old failure", "Late failure"), {
          flag: "a",
        });
        yield* TestClock.adjust("150 millis");
        yield* Deferred.await(failed);
        expect(reports).toEqual(["running", "idle", "running", "Late failure"]);
      } else expect(reports).toEqual(["running", "idle", "running", "idle"]);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect.each(["live", "replay", "after grace", "after a good round"] as const)(
  "Kimi reports a failed round and its late pause once (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const sessionId = "goal-session";
      const dir = path.join(home, "sessions", "project", sessionId, "agents", "main");
      yield* fs.makeDirectory(dir, { recursive: true });
      const wire = path.join(dir, "wire.jsonl");
      const fail = '{"type":"turn.ended","reason":"failed","error":{"message":"Failed"}}\n';
      const pause = '{"type":"goal.update","status":"paused","reason":"Failed earlier"}\n';
      yield* fs.writeFileString(wire, fail.replace("Failed", "Old error"));
      const scope = yield* Effect.scope;
      const workers: Fiber.Fiber<void>[] = [];
      const flush = Effect.gen(function* () {
        yield* TestClock.adjust("150 millis");
        for (const worker of workers.splice(0)) yield* Fiber.join(worker);
      });
      let handle!: (notice: AcpSchema.SessionNotification) => Effect.Effect<void>;
      const reports: string[] = [];
      const goals: string[] = [];
      yield* registerKimiTurns(
        {
          runtime: {
            handleSessionUpdate: (fn: typeof handle) => {
              handle = fn;
              return Effect.void;
            },
            forkInRuntime: (work: Effect.Effect<void>) =>
              Effect.forkIn(work, scope).pipe(Effect.map((fiber) => void workers.push(fiber))),
          },
          reportGoal: ({ goal }: { goal: { status: string } }) =>
            Effect.sync(() => void goals.push(goal.status)),
          reportForegroundWork: ({
            state,
            failure,
          }: {
            state: string;
            failure?: { message: string };
          }) => Effect.sync(() => void reports.push(failure?.message ?? state)),
        } as never,
        { environment: { KIMI_CODE_HOME: home }, path, fileSystem: fs },
      );
      const replay = scenario === "replay";
      const send = (update: AcpSchema.SessionUpdate, isReplay = false) =>
        handle({ sessionId, update, _meta: { isReplay } });
      const usage = { sessionUpdate: "usage_update", used: 1, size: 100 } as const;
      yield* send(
        {
          sessionUpdate: "tool_call",
          toolCallId: "goal",
          title: "CreateGoal",
          rawInput: { objective: "Go" },
        },
        replay,
      );
      yield* send(
        { sessionUpdate: "tool_call_update", toolCallId: "goal", status: "completed" },
        replay,
      );
      yield* send(usage, replay);
      yield* flush;
      expect(reports).toEqual(replay ? [] : ["running", "idle"]);
      expect(goals).toEqual(replay ? [] : ["active"]);
      reports.length = goals.length = 0;

      yield* fs.writeFileString(wire, fail, { flag: "a" });
      yield* send(usage);
      if (scenario === "after a good round") {
        // The goal went on, so what pauses it later has a reason of its own.
        yield* flush;
        const say = {
          sessionUpdate: "agent_message_chunk",
          messageId: "good",
          content: { type: "text", text: "Done" },
        } as const;
        yield* send(say);
        yield* fs.writeFileString(wire, '{"type":"turn.ended","reason":"completed"}\n', {
          flag: "a",
        });
        yield* send(usage);
        yield* send(say);
        yield* fs.writeFileString(wire, pause, { flag: "a" });
        yield* send(usage);
        yield* flush;
        expect(goals).toEqual(["paused"]);
        expect(reports).toEqual(["Failed", "running", "idle", "running", "Failed earlier"]);
        return;
      }
      if (scenario === "after grace") yield* flush;
      yield* fs.writeFileString(wire, pause, { flag: "a" });
      yield* flush;
      if (scenario !== "after grace") expect(goals).toEqual(["paused"]);
      expect(reports).toEqual(["Failed"]);

      yield* send({
        sessionUpdate: "agent_message_chunk",
        messageId: "next",
        content: { type: "text", text: "Done" },
      });
      yield* send(usage);
      yield* flush;
      expect(goals).toEqual(["paused"]);
      expect(reports).toEqual(["Failed", "running", "idle"]);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
