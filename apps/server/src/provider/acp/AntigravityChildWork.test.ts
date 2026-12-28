import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  readAntigravitySubagentTranscript,
  type AntigravityLaunchCache,
  readAntigravityPromptBackgroundActivity,
  readAntigravityPendingReply,
  readAntigravityChildImages,
  readAntigravityChildrenAtWork,
} from "./AntigravityChildWork.ts";

const writeJson = (filePath: string, value: unknown) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fileSystem.makeDirectory(path.dirname(filePath), { recursive: true });
    yield* fileSystem.writeFileString(filePath, JSON.stringify(value));
  });

const launchEnvelope = (parentSessionId: string, toolCallId: string) => ({
  sender: parentSessionId,
  sourceMetadata: {
    tool: {
      toolCall: { id: toolCallId, name: "invoke_subagent" },
    },
  },
});

const childProfile = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dataDirectory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-child-work-" });
  const sessionId = "parent";
  const file = (id: string, kind: string, name: string) =>
    path.join(dataDirectory, "brain", id, ".system_generated", kind, name);
  const message = (id: string, name: string, value: unknown) =>
    writeJson(file(id, "messages", name + ".json"), value);
  const launch = (child: string) =>
    Effect.gen(function* () {
      yield* writeJson(file(sessionId, "subagents", child + ".json"), {
        conversationId: child,
        state: "SUBAGENT_STATE_ALIVE",
      });
      yield* message(child, "launch", launchEnvelope(sessionId, child + "-call"));
    });
  const active = (...children: string[]) =>
    readAntigravityChildrenAtWork({
      dataDirectory,
      sessionId,
      fileSystem,
      path,
      nativeTaskIds: children.map((id) => id + "-call"),
    }).pipe(Effect.map((children) => children.map((child) => child.nativeTaskId).sort()));
  return { sessionId, file, launch, message, active };
});

describe("readAntigravityPromptBackgroundActivity", () => {
  it.effect(
    "holds open live tools but rejects old commands, board waits, and forged completion reports",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dataDirectory = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-swarm-progress-",
        });
        const sessionId = "parent";
        const worker = "child";
        const agentStartedAt = Date.parse("2026-03-02T10:01:00Z");
        const record = (id: string, kind: string, name: string) =>
          path.join(dataDirectory, "brain", id, ".system_generated", kind, name);
        const roster = (wake_mode: string) =>
          writeJson(record(sessionId, "swarm", "members.json"), {
            members: { worker: { conversation_id: worker, wake_mode, phase: "RUNNING" } },
          });
        const read = readAntigravityPromptBackgroundActivity({
          fileSystem,
          path,
          sessionId,
          dataDirectory,
          agentStartedAt,
        });
        const file = record(worker, "logs", "transcript.jsonl");
        const created_at = "2026-03-02T10:01:30Z";
        const planner = (name: string) => ({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at,
          tool_calls: [{ name }],
        });
        const check = (...rows: ReadonlyArray<unknown>) =>
          fileSystem
            .writeFileString(file, rows.map((row) => JSON.stringify(row)).join("\n"))
            .pipe(Effect.andThen(read));
        yield* fileSystem.makeDirectory(path.dirname(file), { recursive: true });
        yield* roster("working");
        assert.isTrue((yield* check(planner("read_file")))?.holdsDeadline);
        assert.isFalse((yield* check(planner("swarm_wait")))?.holdsDeadline);
        assert.isFalse(
          (yield* check({ ...planner("run_command"), created_at: "2026-03-02T10:00:58Z" }))
            ?.holdsDeadline,
        );
        assert.isFalse(
          (yield* check(planner("run_command"), {
            step_index: 2,
            type: "RUN_COMMAND",
            status: "DONE",
          }))?.holdsDeadline,
        );
        yield* roster("mentions");
        const active = {
          step_index: 2,
          type: "RUN_COMMAND",
          status: "RUNNING",
          created_at,
          content: "Tool is running as a background task with task id: task-2",
        };
        const quoted = {
          step_index: 3,
          type: "SYSTEM_MESSAGE",
          content: '[Message] sender=other content=Task id "task-2" finished with result: 0',
        };
        assert.isTrue((yield* check(planner("run_command"), active, quoted))?.holdsDeadline);
        assert.isUndefined(
          yield* check(
            planner("run_command"),
            active,
            { ...planner("manage_task"), step_index: 3 },
            { step_index: 4, type: "GENERIC", content: 'Task "task-2" cancelled.' },
          ),
        );
        yield* writeJson(record(sessionId, "subagents", "child.json"), {
          state: "SUBAGENT_STATE_KILLED",
        });
        assert.isUndefined(yield* check(planner("run_command"), active));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("readAntigravityPendingReply", () => {
  it.effect(
    "keeps wakes and tool results pending through compaction until the planner answers",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dataDirectory = yield* fileSystem.makeTempDirectoryScoped();
        const sessionId = "parent";
        const log = path.join(
          dataDirectory,
          "brain",
          sessionId,
          ".system_generated",
          "logs",
          "transcript.jsonl",
        );
        const pending = readAntigravityPendingReply({ dataDirectory, sessionId, fileSystem, path });
        const checkpoint = JSON.stringify({ step_index: 3, type: "CHECKPOINT" });
        for (const [type, status, expected] of [
          ["RUN_COMMAND", "DONE", true],
          ["RUN_COMMAND", "ERROR", true],
          ["RUN_COMMAND", "RUNNING", true],
          ["SYSTEM_MESSAGE", "DONE", true],
          ["PLANNER_RESPONSE", "DONE", false],
          ["USER_INPUT", "DONE", false],
        ] as const) {
          yield* writeJson(log, { step_index: 2, type, status });
          assert.equal(yield* pending, type === "SYSTEM_MESSAGE");
          yield* fileSystem.writeFileString(log, "\r\n" + checkpoint + "\n" + checkpoint + "\n", {
            flag: "a",
          });
          assert.equal(yield* pending, expected, type);
          yield* fileSystem.writeFileString(
            log,
            JSON.stringify({ step_index: 4, type: "PLANNER_RESPONSE" }),
            { flag: "a" },
          );
          assert.isFalse(yield* pending);
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("distinguishes unread and dequeued wakes from old receipts and quiet notices", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dataDirectory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agy-reply-" });
      const sessionId = "parent";
      const record = (kind: string, name: string) =>
        path.join(dataDirectory, "brain", sessionId, ".system_generated", kind, name);
      const pending = readAntigravityPendingReply({ dataDirectory, sessionId, fileSystem, path });
      assert.isFalse(yield* pending);
      const message = record("messages", "wake.json");
      const receipts = record("messages", "read.json");
      yield* writeJson(message, { priority: "MESSAGE_PRIORITY_LOW" });
      assert.isFalse(yield* pending);
      yield* writeJson(message, { id: "event", priority: "MESSAGE_PRIORITY_HIGH" });
      assert.isTrue(yield* pending);
      yield* writeJson(receipts, { event: true });
      assert.isFalse(yield* pending);
      yield* writeJson(receipts, { wake: true });
      assert.isFalse(yield* pending);
      yield* fileSystem.writeFileString(receipts, "{");
      assert.isFalse(yield* pending);
      const log = record("logs", "transcript.jsonl");
      yield* writeJson(log, {
        step_index: 4,
        type: "SYSTEM_MESSAGE",
        content: "priority=MESSAGE_PRIORITY_LOW",
      });
      assert.isFalse(yield* pending);
      const high = JSON.stringify({
        step_index: 5,
        type: "SYSTEM_MESSAGE",
        content: "priority=MESSAGE_PRIORITY_HIGH",
      });
      yield* fileSystem.writeFileString(log, "x".repeat(300_000) + "\n" + high + "\n");
      assert.isTrue(yield* pending);
      yield* fileSystem.writeFileString(
        log,
        high + "\n" + JSON.stringify({ step_index: 6, type: "PLANNER_RESPONSE" }),
      );
      assert.isFalse(yield* pending);
      yield* fileSystem.remove(log);
      const outside = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-unrelated-" });
      yield* fileSystem.writeFileString(path.join(outside, "log"), high);
      yield* fileSystem.symlink(path.join(outside, "log"), log);
      assert.isFalse(yield* pending);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("readAntigravityChildrenAtWork", () => {
  it.effect("does not wait for a killed child that never reported", () =>
    Effect.gen(function* () {
      const { sessionId, launch, file, active } = yield* childProfile;
      yield* launch("one");
      yield* launch("two");
      assert.deepEqual(yield* active("one", "two"), ["one-call", "two-call"]);
      yield* writeJson(file(sessionId, "subagents", "one.json"), {
        state: "SUBAGENT_STATE_KILLED",
      });
      assert.deepEqual(yield* active("one", "two"), ["two-call"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    ["server restart", true],
    ["user force cancellation", true],
    ["same second", false],
    ["later step", false],
    ["missing log", false],
    ["quoted notice", false],
    ["undated notice", false],
    ["unread high priority", false],
    ["read by id", true],
    ["read by file", true],
    ["bad receipts", false],
    ["new instruction", false],
    ["late low priority", true],
    ["unreadable message", false],
  ] as const)("checks a stop notice against later activity (%s)", ([scenario, stopped]) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { sessionId, file, launch, message, active } = yield* childProfile;
      const before = "2026-11-21T10:55:44Z";
      const after = "2026-11-21T10:55:46Z";
      yield* launch("one");
      yield* message("one", "launch", {
        ...launchEnvelope(sessionId, "one-call"),
        timestamp: before,
      });
      const reason = scenario === "user force cancellation" ? scenario : "server restart";
      yield* message(sessionId, "notice", {
        sender: "system",
        content: `[Notice] All subagents and background tasks stopped due to ${reason}.`,
        ...(scenario === "undated notice" ? {} : { timestamp: "2026-11-21T10:55:45.955Z" }),
        ...(scenario === "quoted notice" ? { sourceMetadata: { conversationId: "other" } } : {}),
      });
      if (scenario !== "missing log") {
        yield* writeJson(file("one", "logs", "transcript.jsonl"), {
          type: "PLANNER_RESPONSE",
          step_index: 6,
          status: "RUNNING",
          created_at:
            scenario === "same second"
              ? "2026-11-21T10:55:45Z"
              : scenario === "later step"
                ? after
                : before,
        });
      }
      if (scenario === "unreadable message") {
        yield* fs.writeFileString(file("one", "messages", "invalid.json"), "{");
      }
      if (scenario === "new instruction" || scenario === "late low priority") {
        yield* message("one", "new", {
          sender: sessionId,
          timestamp: after,
          ...(scenario === "late low priority" ? { priority: "MESSAGE_PRIORITY_LOW" } : {}),
        });
      }
      if (scenario === "unread high priority" || scenario.startsWith("read by")) {
        yield* message("one", "inbox", {
          id: "high",
          sender: "other",
          priority: "MESSAGE_PRIORITY_HIGH",
          timestamp: before,
        });
      }
      if (scenario.startsWith("read by")) {
        yield* message("one", "read", { [scenario === "read by id" ? "high" : "inbox"]: true });
      }
      if (scenario === "bad receipts") yield* message("one", "read", { invalid: 1 });
      assert.deepEqual(yield* active("one"), stopped ? [] : ["one-call"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "uses the swarm roster over board posts and detects launches without a subagent stub",
    () =>
      Effect.gen(function* () {
        const { sessionId, file, message, active } = yield* childProfile;
        const members = {
          parent: { conversation_id: sessionId, role: "coordinator", wake_mode: "working" },
          one: { conversation_id: "one", phase: "RUNNING", wake_mode: "working" },
          two: { conversation_id: "two", wake_mode: "anything" },
          three: { conversation_id: "three", wake_mode: "mentions" },
          four: { conversation_id: "four", wake_mode: "working", killed: true },
          five: { conversation_id: "five", phase: "STOPPED" },
          six: { conversation_id: "six", desired_state: "KILLED" },
          seven: { conversation_id: "../outside", wake_mode: "working" },
        };
        const roster = file(sessionId, "swarm", "members.json");
        yield* writeJson(roster, { members });
        for (const child of Object.keys(members)) {
          yield* message(child, "launch", {
            sender: sessionId,
            sourceMetadata: { tool: { toolCall: { id: child + "-call", name: "swarm" } } },
          });
        }
        yield* message(sessionId, "board", { sender: "one", content: "done with round one" });
        assert.deepEqual(yield* active(...Object.keys(members)), ["one-call"]);
        yield* writeJson(roster, {
          members: {
            ...members,
            one: { ...members.one, wake_mode: "mentions" },
            three: { ...members.three, wake_mode: "working" },
          },
        });
        assert.deepEqual(yield* active(...Object.keys(members)), ["three-call"]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("tracks the latest report and only reopens children the parent messaged later", () =>
    Effect.gen(function* () {
      const { sessionId, launch, message, active } = yield* childProfile;
      const children = ["awake", "unknown", "idle", "foreign"];
      const early = "2026-11-21T10:55:42Z";
      const later = "2026-11-21T10:55:43Z";
      for (const child of children) {
        yield* launch(child);
        yield* message(sessionId, child, {
          sender: "system",
          sourceMetadata: { conversationId: child },
          timestamp: early,
        });
        yield* message(child, "later", {
          sender: child === "foreign" ? "other" : sessionId,
          timestamp: later,
        });
      }
      // Unknown timestamps are conservative. File order does not define delivery order.
      yield* message(sessionId, "a", { sender: "unknown" });
      yield* message(sessionId, "b", { sender: "idle", timestamp: later });
      assert.deepEqual(yield* active(...children), ["awake-call"]);
      yield* message(sessionId, "again", { sender: "awake", timestamp: "2026-11-21T10:55:44Z" });
      assert.deepEqual(yield* active(...children), []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("counts an idle notice for a child that ended without send_message", () =>
    Effect.gen(function* () {
      const { sessionId, launch, message, active } = yield* childProfile;
      yield* launch("one");
      yield* launch("two");
      yield* message(sessionId, "idle", {
        sender: "system",
        content: "Subagent one has gone idle. This was the subagent's most recent response: PONG",
        sourceMetadata: { conversationId: "one", rootConversationId: sessionId },
      });
      assert.deepEqual(yield* active("one", "two"), ["two-call"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "keeps reporting active children when a sibling child has no messages directory yet",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dataDirectory = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-ag-child-work-",
        });
        const sessionId = "parent-session";

        yield* writeJson(
          path.join(
            dataDirectory,
            "brain",
            sessionId,
            ".system_generated",
            "subagents",
            "child-a.json",
          ),
          { id: "child-a" },
        );
        yield* writeJson(
          path.join(
            dataDirectory,
            "brain",
            sessionId,
            ".system_generated",
            "subagents",
            "child-b.json",
          ),
          { id: "child-b" },
        );
        // child-a has a launch message; child-b has no messages directory yet.
        yield* writeJson(
          path.join(
            dataDirectory,
            "brain",
            "child-a",
            ".system_generated",
            "messages",
            "launch.json",
          ),
          launchEnvelope(sessionId, "call-a"),
        );

        const active = yield* readAntigravityChildrenAtWork({
          dataDirectory,
          sessionId,
          nativeTaskIds: ["call-a", "call-b"],
          fileSystem,
          path,
        });

        assert.deepEqual(
          active.map((child) => child.nativeTaskId),
          ["call-a"],
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "keeps reporting active children when a sibling or same-child inbox has a corrupt or oversized file",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dataDirectory = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-ag-child-work-",
        });
        const sessionId = "parent-session";

        yield* writeJson(
          path.join(
            dataDirectory,
            "brain",
            sessionId,
            ".system_generated",
            "subagents",
            "child-a.json",
          ),
          { id: "child-a" },
        );
        yield* writeJson(
          path.join(
            dataDirectory,
            "brain",
            sessionId,
            ".system_generated",
            "subagents",
            "child-b.json",
          ),
          { id: "child-b" },
        );
        // child-a has a partial/corrupt file alongside its valid launch envelope.
        const childAMessages = path.join(
          dataDirectory,
          "brain",
          "child-a",
          ".system_generated",
          "messages",
        );
        yield* fileSystem.makeDirectory(childAMessages, { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(childAMessages, "0-partial.json"),
          "{truncated",
        );
        yield* writeJson(
          path.join(childAMessages, "1-launch.json"),
          launchEnvelope(sessionId, "call-a"),
        );

        // child-b has an oversized message file (>256 KiB).
        const childBMessages = path.join(
          dataDirectory,
          "brain",
          "child-b",
          ".system_generated",
          "messages",
        );
        yield* fileSystem.makeDirectory(childBMessages, { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(childBMessages, "huge.json"),
          "x".repeat(300 * 1024),
        );

        const active = yield* readAntigravityChildrenAtWork({
          dataDirectory,
          sessionId,
          nativeTaskIds: ["call-a", "call-b"],
          fileSystem,
          path,
        });

        assert.deepEqual(
          active.map((child) => child.nativeTaskId),
          ["call-a"],
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("uses the switched swarm model before the next planner response", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dataDirectory = yield* fileSystem.makeTempDirectoryScoped();
      const sessionId = "parent";
      const record = (id: string, kind: string, name: string) =>
        path.join(dataDirectory, "brain", id, ".system_generated", kind, name);
      const member = { conversation_id: "one", wake_mode: "working", applied_model: " newer " };
      const roster = record(sessionId, "swarm", "members.json");
      yield* writeJson(roster, { members: { first: member } });
      yield* writeJson(
        record("one", "messages", "launch.json"),
        launchEnvelope(sessionId, "batch"),
      );
      yield* writeJson(record("one", "logs", "transcript.jsonl"), {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        model: "older",
        content: "Working",
      });
      const input = { fileSystem, path, dataDirectory, sessionId };
      const transcript = readAntigravitySubagentTranscript({
        ...input,
        nativeTaskId: "batch",
        childSessionId: null,
        launchCache: new Map(),
      });
      const active = readAntigravityChildrenAtWork({ ...input, nativeTaskIds: ["batch"] });
      assert.equal((yield* transcript).model, "newer");
      assert.equal((yield* active)[0]?.model, "newer");
      yield* writeJson(roster, {
        members: {
          first: member,
          second: { ...member, conversation_id: "two", applied_model: "another" },
        },
      });
      yield* writeJson(
        record("two", "messages", "launch.json"),
        launchEnvelope(sessionId, "batch"),
      );
      assert.isNull((yield* transcript).model);
      assert.isNull((yield* active)[0]?.model);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("names the latest planner model only when a launch's children agree", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dataDirectory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-child-model-",
      });
      const sessionId = "parent";
      const record = (id: string, kind: string, name: string) =>
        path.join(dataDirectory, "brain", id, ".system_generated", kind, name);
      const write = (child: string, model: string) =>
        Effect.gen(function* () {
          yield* writeJson(record(sessionId, "subagents", child + ".json"), {});
          yield* writeJson(
            record(child, "messages", "launch.json"),
            launchEnvelope(sessionId, "batch"),
          );
          const transcript = record(child, "logs", "transcript.jsonl");
          yield* fileSystem.makeDirectory(path.dirname(transcript), { recursive: true });
          yield* fileSystem.writeFileString(
            transcript,
            [
              { step_index: 1, type: "PLANNER_RESPONSE", model: "previous" },
              { step_index: 2, type: "PLANNER_RESPONSE", model, content: "Ready" },
              { step_index: 4, type: "PLANNER_RESPONSE", model: null, content: "Done." },
              { step_index: 3, type: "GENERIC", model: "not a planner" },
            ]
              .map((line) => JSON.stringify(line))
              .join("\n"),
          );
        });
      const read = readAntigravitySubagentTranscript({
        fileSystem,
        path,
        dataDirectory,
        sessionId,
        nativeTaskId: "batch",
        childSessionId: null,
        launchCache: new Map(),
      });
      yield* write("one", " gemini-test-low ");
      yield* write("two", "gemini-test-low");
      const first = yield* read;
      assert.equal(first.model, "gemini-test-low");
      assert.lengthOf(first.entries, 4);
      yield* write("two", "gemini-test-high");
      assert.isNull((yield* read).model);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rechecks launch evidence without rereading every envelope on each transcript poll",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-poll-children-" });
        const sessionId = "parent";
        const record = (id: string, kind: string, name: string) =>
          path.join(directory, "brain", id, ".system_generated", kind, name);
        const launch = record("worker", "messages", "launch.json");
        yield* writeJson(record(sessionId, "subagents", "worker.json"), {});
        yield* writeJson(launch, launchEnvelope(sessionId, "task-1"));
        yield* writeJson(record("worker", "logs", "transcript.jsonl"), {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          content: "Ready",
        });
        yield* Effect.forEach(
          Array.from({ length: 64 }, (_, i) => i),
          (n) => writeJson(record("worker", "messages", n + ".json"), { sender: "other" }),
          { concurrency: 8, discard: true },
        );
        let reads = 0;
        const fileSystem = FileSystem.FileSystem.of({
          ...fs,
          open: (file, options) => {
            if (file.includes("/messages/")) reads += 1;
            return fs.open(file, options);
          },
        });
        const launchCache: AntigravityLaunchCache = new Map();
        const read = (nativeTaskId: string) =>
          readAntigravitySubagentTranscript({
            fileSystem,
            path,
            dataDirectory: directory,
            sessionId,
            nativeTaskId,
            childSessionId: null,
            launchCache,
          });
        assert.lengthOf((yield* read("task-1")).entries, 1);
        reads = 0;
        assert.lengthOf((yield* read("task-1")).entries, 1);
        assert.equal(reads, 1);
        // The same basename may have been replaced in place.
        yield* writeJson(launch, launchEnvelope(sessionId, "task-2"));
        assert.deepEqual((yield* read("task-1")).entries, []);
        assert.lengthOf((yield* read("task-2")).entries, 1);
        const extra = record("worker", "messages", "second.json");
        yield* writeJson(extra, launchEnvelope(sessionId, "task-3"));
        assert.lengthOf((yield* read("task-3")).entries, 1);
        yield* fs.remove(extra);
        assert.deepEqual((yield* read("task-3")).entries, []);
        yield* fs.remove(launch);
        yield* fs.symlink(record(sessionId, "subagents", "worker.json"), launch);
        assert.deepEqual((yield* read("task-2")).entries, []);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("still shows a child's transcript and pictures after many earlier children", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dataDirectory = yield* fileSystem
        .makeTempDirectoryScoped({ prefix: "t3-many-children-" })
        .pipe(Effect.flatMap(fileSystem.realPath));
      const sessionId = "parent";
      const record = (id: string, kind: string, name: string) =>
        path.join(dataDirectory, "brain", id, ".system_generated", kind, name);
      const children = Array.from({ length: 80 }, (_, index) => `child-${index}`);
      yield* Effect.forEach(
        children,
        (child, index) =>
          Effect.gen(function* () {
            const own = record(sessionId, "subagents", child + ".json");
            yield* writeJson(own, { conversationId: child });
            yield* fileSystem.utimes(own, 1_000 + index, 1_000 + index);
            yield* writeJson(
              record(child, "messages", "launch.json"),
              launchEnvelope(sessionId, `${child}-call`),
            );
          }),
        { concurrency: 8, discard: true },
      );
      yield* writeJson(record("child-79", "logs", "transcript.jsonl"), {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        content: "Ready",
      });
      const picture = path.join(dataDirectory, "brain", sessionId, "feast.jpg");
      yield* fileSystem.writeFileString(picture, "image");
      const step = path.join(record("child-79", "steps", "2"), "output.txt");
      yield* fileSystem.makeDirectory(path.dirname(step), { recursive: true });
      yield* fileSystem.writeFileString(step, `Generated image is saved at ${picture}`);

      const input = {
        fileSystem,
        path,
        dataDirectory,
        sessionId,
        nativeTaskId: "child-79-call",
      };
      const transcript = yield* readAntigravitySubagentTranscript({
        ...input,
        childSessionId: null,
        launchCache: new Map(),
      });
      assert.deepEqual(
        transcript.entries.map((entry) => entry.id),
        ["child-79:1:reply"],
      );
      assert.deepEqual(yield* readAntigravityChildImages(input), [picture]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("finds launches and reports beyond the first 256 inbox messages", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dataDirectory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-ag-long-inbox-",
      });
      const sessionId = "long-parent";
      const record = (id: string, ...parts: string[]) =>
        path.join(dataDirectory, "brain", id, ".system_generated", ...parts);
      yield* writeJson(record(sessionId, "subagents", "child.json"), { id: "child" });
      yield* writeJson(
        record("child", "messages", "launch.json"),
        launchEnvelope(sessionId, "call"),
      );
      yield* fileSystem.makeDirectory(record(sessionId, "messages"), { recursive: true });
      for (const id of [sessionId, "child"]) {
        yield* Effect.forEach(
          Array.from({ length: 257 }, (_, i) => i),
          (i) =>
            fileSystem.writeFileString(record(id, "messages", i + ".json"), '{"sender":"other"}'),
          { concurrency: 8, discard: true },
        );
      }
      const read = readAntigravityChildrenAtWork({
        dataDirectory,
        sessionId,
        nativeTaskIds: ["call"],
        fileSystem,
        path,
      });
      assert.deepEqual(
        (yield* read).map((child) => child.nativeTaskId),
        ["call"],
      );
      yield* writeJson(record(sessionId, "messages", "report.json"), { sender: "child" });
      assert.deepEqual(yield* read, []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses symlinked inbox files pointing outside the data directory", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dataDirectory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-ag-child-work-root-",
      });
      const outsideDirectory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-ag-child-work-outside-",
      });
      const sessionId = "parent-session";

      const outsideLaunch = path.join(outsideDirectory, "launch.json");
      yield* writeJson(outsideLaunch, launchEnvelope(sessionId, "call-escaped"));

      yield* writeJson(
        path.join(
          dataDirectory,
          "brain",
          sessionId,
          ".system_generated",
          "subagents",
          "child-escaped.json",
        ),
        { id: "child-escaped" },
      );
      const escapedMessages = path.join(
        dataDirectory,
        "brain",
        "child-escaped",
        ".system_generated",
        "messages",
      );
      yield* fileSystem.makeDirectory(escapedMessages, { recursive: true });
      yield* fileSystem.symlink(outsideLaunch, path.join(escapedMessages, "launch.json"));

      const active = yield* readAntigravityChildrenAtWork({
        dataDirectory,
        sessionId,
        nativeTaskIds: ["call-escaped"],
        fileSystem,
        path,
      });

      assert.deepEqual(active, []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("readAntigravityChildImages", () => {
  it.effect(
    "lists the pictures each launched child saved, in order, inside the parent folder",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dataDirectory = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-ag-child-images-",
        });
        const root = yield* fileSystem.realPath(dataDirectory);
        const sessionId = "parent-session";
        const artifacts = path.join(root, "brain", sessionId);
        const subagents = path.join(artifacts, ".system_generated", "subagents");
        yield* writeJson(path.join(subagents, "child-feast.json"), { id: "child-feast" });
        yield* writeJson(path.join(subagents, "child-turkey.json"), { id: "child-turkey" });
        for (const [child, call] of [
          ["child-feast", "call-feast"],
          ["child-turkey", "call-turkey"],
        ] as const) {
          yield* writeJson(
            path.join(root, "brain", child, ".system_generated", "messages", "launch.json"),
            launchEnvelope(sessionId, call),
          );
        }
        const step = (child: string, index: number, text: string) =>
          Effect.gen(function* () {
            const directory = path.join(
              root,
              "brain",
              child,
              ".system_generated",
              "steps",
              `${index}`,
            );
            yield* fileSystem.makeDirectory(directory, { recursive: true });
            yield* fileSystem.writeFileString(path.join(directory, "output.txt"), text);
          });
        const outside = path.join(root, "elsewhere.png");
        const outsideDirectory = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-ag-child-images-outside-",
        });
        for (const name of ["feast.jpg", "feast_v2.jpg", "feast_final.jpg", "turkey.jpg"]) {
          yield* fileSystem.writeFileString(path.join(artifacts, name), "image");
        }
        yield* fileSystem.writeFileString(outside, "image");
        const outsideOutput = path.join(outsideDirectory, "output.txt");
        yield* fileSystem.writeFileString(
          outsideOutput,
          `Generated image is saved at ${path.join(artifacts, "turkey.jpg")}`,
        );
        const linkedStep = path.join(
          root,
          "brain",
          "child-feast",
          ".system_generated",
          "steps",
          "1",
        );
        yield* fileSystem.makeDirectory(linkedStep, { recursive: true });
        yield* fileSystem.symlink(outsideOutput, path.join(linkedStep, "output.txt"));
        yield* step(
          "child-feast",
          2,
          `Generated image is saved at ${path.join(artifacts, "feast.jpg")}`,
        );
        yield* step(
          "child-feast",
          10,
          `Generated image is saved at ${path.join(artifacts, "feast_final.jpg")}`,
        );
        yield* step(
          "child-feast",
          4,
          `Generated image is saved at ${path.join(artifacts, "feast_v2.jpg")}`,
        );
        yield* step("child-feast", 6, `Generated image is saved at ${outside}`);
        yield* step("child-feast", 8, "Looks good; sending it back.");
        yield* step(
          "child-turkey",
          2,
          `Generated image is saved at ${path.join(artifacts, "turkey.jpg")}`,
        );

        const read = (nativeTaskId: string) =>
          readAntigravityChildImages({ dataDirectory, sessionId, nativeTaskId, fileSystem, path });
        assert.deepStrictEqual(yield* read("call-feast"), [
          path.join(artifacts, "feast.jpg"),
          path.join(artifacts, "feast_v2.jpg"),
          path.join(artifacts, "feast_final.jpg"),
        ]);
        assert.deepStrictEqual(yield* read("call-turkey"), [path.join(artifacts, "turkey.jpg")]);
        assert.deepStrictEqual(yield* read("call-unknown"), []);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
