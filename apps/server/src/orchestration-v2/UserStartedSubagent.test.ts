import { assert, describe, it } from "@effect/vitest";
import {
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { delegatedCompletionWakeDetail } from "./NotificationMailbox.ts";
import { userStartedSubagentNotice } from "./ProviderTurnStartService.ts";
import { taskReference } from "./taskReference.ts";

const now = DateTime.makeUnsafe("2026-11-17T20:00:00.000Z");
const leadThreadId = ThreadId.make("thread:lead");

const task = (overrides: Partial<OrchestrationV2Subagent> = {}): OrchestrationV2Subagent => ({
  id: NodeId.make("node:delegated-task:user-start"),
  threadId: leadThreadId,
  runId: RunId.make("run:lead:1"),
  parentNodeId: NodeId.make("node:lead-root"),
  origin: "app_owned",
  createdBy: "agent",
  driver: ProviderDriverKind.make("codex"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerThreadId: null,
  childThreadId: ThreadId.make("thread:child"),
  nativeTaskRef: null,
  prompt: "Check why the build is slow",
  title: null,
  model: "gpt-5.4",
  status: "completed",
  result: "The cache key changes on every run.",
  startedAt: now,
  completedAt: now,
  updatedAt: now,
  ...overrides,
});

describe("what the lead reads about a subagent the user started", () => {
  it("names who started it and what was asked", () => {
    const started = task({ createdBy: "user" });
    assert.equal(
      delegatedCompletionWakeDetail([started.id], [started]),
      `Subagent "Check why the build is slow" (${taskReference(started.id)}) completed (codex/gpt-5.4) (started by the user, who asked: Check why the build is slow)\nThe cache key changes on every run.`,
    );
  });

  it("points at the subagent's own chat, which a lead with subagents off can still read", () => {
    const silent = task({ createdBy: "user", result: null });
    assert.include(
      delegatedCompletionWakeDetail([silent.id], [silent]),
      'No result text. Read t3_thread_read({threadId:"thread:child"}).',
    );
    const long = task({ createdBy: "user", result: "y".repeat(17_000) });
    const [continuation, , excerpt] = delegatedCompletionWakeDetail([long.id], [long]).split("\n");
    assert.equal(
      continuation,
      `… ${17_000 - excerpt!.length} report bytes omitted. Continue with t3_thread_read({threadId:"thread:child"}).`,
    );
    // The lead's own subagents read as before.
    const own = task({ result: null });
    assert.include(
      delegatedCompletionWakeDetail([own.id], [own]),
      `Read task_status({taskId:"${taskReference(own.id)}"}).`,
    );
  });

  it("keeps a long or multi-line task to one short line", () => {
    const started = task({
      createdBy: "user",
      prompt: `Look at\n  the build.\n${"x".repeat(600)}`,
    });
    const header = delegatedCompletionWakeDetail([started.id], [started]).split("\n")[0]!;
    assert.include(header, "who asked: Look at the build. xxx");
    assert.include(header, "…)");
    assert.isBelow(header.length, 420);
  });

  it("names the lead's own subagent by its title and id", () => {
    const own = task();
    assert.equal(
      delegatedCompletionWakeDetail([own.id], [own]),
      `Subagent "Check why the build is slow" (${taskReference(own.id)}) completed (codex/gpt-5.4)\nThe cache key changes on every run.`,
    );
  });

  it("front-loads mixed outcomes without dropping any report text", () => {
    const completed = task({
      id: NodeId.make("node:mixed-completed"),
      result: "READY-TO-MERGE: targeted tests passed.",
    });
    const failed = task({
      id: NodeId.make("node:mixed-failed"),
      status: "failed",
      result: "FAILURE: typecheck exited 2.\nExact failure details stay here.",
    });
    const waiting = task({
      id: NodeId.make("node:mixed-waiting"),
      status: "waiting",
      result: null,
    });
    const wake = delegatedCompletionWakeDetail(
      [completed.id, failed.id, waiting.id],
      [completed, failed, waiting],
    );
    const sections = wake.split("\n\n");
    assert.lengthOf(sections, 3);
    assert.include(sections[0]!, `(${taskReference(completed.id)}) completed (`);
    assert.include(sections[0]!, "READY-TO-MERGE: targeted tests passed.");
    assert.include(sections[1]!, `(${taskReference(failed.id)}) FAILED (`);
    assert.include(sections[1]!, "FAILURE: typecheck exited 2.\nExact failure details stay here.");
    assert.include(sections[2]!, `(${taskReference(waiting.id)}) NEEDS AN ANSWER (`);
    assert.include(sections[2]!, "No result text. Read");
  });

  it("writes one header when a batch repeats a task", () => {
    const own = task({ result: "The one final summary." });
    const wake = delegatedCompletionWakeDetail([own.id, own.id], [own]);
    assert.lengthOf([...wake.matchAll(/^Subagent "/gmu)], 1);
    assert.lengthOf([...wake.matchAll(/The one final summary\./gu)], 1);
  });

  it("includes a 12 KiB report in the wake without forcing a task_status follow-up", () => {
    const report = "r".repeat(12 * 1024);
    const own = task({ result: report });
    const [, ...result] = delegatedCompletionWakeDetail([own.id], [own]).split("\n");
    assert.equal(result.join("\n"), report);
  });

  it("puts the omitted byte count and exact UTF-16 continuation call before the excerpt", () => {
    const report = "a" + "🧪界".repeat(3_000);
    const own = task({ result: report });
    const wake = delegatedCompletionWakeDetail([own.id], [own]);
    const [continuation, header, preview] = wake.split("\n");
    const offset = Number(/summaryOffset:(\d+)/u.exec(continuation ?? "")?.[1]);
    assert.isAtMost(Buffer.byteLength(wake), 16_384);
    assert.include(header!, taskReference(own.id));
    assert.isAbove(offset, 0);
    assert.equal(
      continuation,
      `… ${Buffer.byteLength(report.slice(offset))} report bytes omitted. Continue with task_status({taskId:"${taskReference(own.id)}",summaryOffset:${offset}}).`,
    );
    assert.equal(preview!.length, offset);
    assert.equal(preview! + report.slice(offset), report);
    assert.isTrue(preview!.isWellFormed());
  });

  it("caps a combined multi-subagent wake at 24 KiB with exact continuations for every child", () => {
    const report = "界".repeat(6_000);
    const tasks = Array.from({ length: 4 }, (_, index) =>
      task({
        id: NodeId.make(`node:combined-${index}`),
        childThreadId: ThreadId.make(`thread:combined-${index}`),
        result: report,
      }),
    );
    const wake = delegatedCompletionWakeDetail(
      tasks.map(({ id }) => id),
      tasks,
    );
    assert.isAtMost(Buffer.byteLength(wake), 24 * 1024);
    const sections = wake.split("\n\n");
    assert.lengthOf(sections, 4);
    for (const [index, section] of sections.entries()) {
      const [continuation, header, preview] = section.split("\n");
      const reference = taskReference(tasks[index]!.id);
      const offset = Number(/summaryOffset:(\d+)/u.exec(continuation ?? "")?.[1]);
      assert.include(header!, reference);
      assert.isAbove(offset, 0);
      assert.equal(
        continuation,
        `… ${Buffer.byteLength(report.slice(offset))} report bytes omitted. Continue with task_status({taskId:"${reference}",summaryOffset:${offset}}).`,
      );
      assert.equal(preview!.length, offset);
      assert.equal(preview! + report.slice(offset), report);
      assert.isTrue(preview!.isWellFormed());
    }
  });

  it("gives short reports their full text while fairly clipping large siblings within 24 KiB", () => {
    const shortReport = "Done in 1s.";
    const hugeReport = "h".repeat(18_000);
    const tasks = [
      task({ id: NodeId.make("node:mix-short-1"), result: shortReport }),
      task({ id: NodeId.make("node:mix-huge-1"), result: hugeReport }),
      task({ id: NodeId.make("node:mix-short-2"), result: shortReport }),
      task({ id: NodeId.make("node:mix-huge-2"), result: hugeReport }),
    ];
    const wake = delegatedCompletionWakeDetail(
      tasks.map(({ id }) => id),
      tasks,
    );
    assert.isAtMost(Buffer.byteLength(wake), 24 * 1024);
    const sections = wake.split("\n\n");
    assert.lengthOf(sections, 4);
    assert.notInclude(sections[0]!, "report bytes omitted");
    assert.include(sections[0]!, shortReport);
    assert.notInclude(sections[2]!, "report bytes omitted");
    assert.include(sections[2]!, shortReport);
    assert.include(sections[1]!, "report bytes omitted");
    assert.include(sections[3]!, "report bytes omitted");
    assert.isAtMost(Buffer.byteLength(sections[1]!), 16_384);
    assert.isAtMost(Buffer.byteLength(sections[3]!), 16_384);
  });

  it("shows every check and the start of every report when 100 siblings finish together", () => {
    const tasks = Array.from({ length: 100 }, (_, index) =>
      task({
        id: NodeId.make(`node:delegated-task:parent:task-${index}`),
        title: `Review changes in module ${index}`,
        status: index === 99 ? "failed" : "completed",
        result: `Outcome ${index} ready. ${"界📚".repeat(1_500)}`,
        seen: {
          commands: 10,
          files: 2,
          check: { passed: index !== 99, command: `vp test src/module-${index}.test.ts` },
          commits: ["1234abc"],
          seconds: 217,
        },
      }),
    );
    const wake = delegatedCompletionWakeDetail(
      tasks.map(({ id }) => id),
      tasks,
    );
    assert.isAtMost(Buffer.byteLength(wake), 24 * 1024);
    assert.include(wake, "check FAILED: vp test src/module-99.test.ts");
    const [howToRead, ...reports] = wake.split("\n\n");
    assert.include(howToRead!, "task_status({taskId:<id>,summaryOffset:<next>})");
    assert.lengthOf(reports, tasks.length);
    for (const [index, section] of reports.entries()) {
      const child = tasks[index]!;
      assert.include(section, `(${taskReference(child.id)})`);
      assert.include(section, child.seen!.check!.command);
      const excerpt = section.split("\n").at(-1)!;
      assert.isTrue(excerpt.startsWith(`Outcome ${index} ready.`));
      assert.isTrue(excerpt.isWellFormed());
      const offset = Number(/next (\d+)/u.exec(section)?.[1]);
      assert.equal(excerpt.length, offset);
      assert.equal(excerpt + child.result!.slice(offset), child.result);
      assert.include(section, `${Buffer.byteLength(child.result!.slice(offset))} B omitted`);
    }

    const mixed = [
      task({ createdBy: "user", result: "x".repeat(18_000) }),
      task({ id: NodeId.make("brief"), result: "Nothing changed." }),
      ...tasks.slice(2),
    ];
    const joined = delegatedCompletionWakeDetail(
      mixed.map(({ id }) => id),
      mixed,
    );
    assert.isAtMost(Buffer.byteLength(joined), 24 * 1024);
    assert.include(joined, 't3_thread_read({threadId:"thread:child"})');
    assert.include(joined, "Nothing changed.");
    assert.include(joined, "Outcome 99 ready.");
  });

  it("keeps short answers that cost less than their read instructions on a busy board", () => {
    const tasks = Array.from({ length: 100 }, (_, index) =>
      task({
        id: NodeId.make(`node:board-task-${index}`),
        title: `Review changes in module ${index}`,
        result: `Fixed the retry in file ${index}. Tests passed. ✅`,
        seen: { commands: 10, files: 2, commits: ["1234abc"], seconds: 217 },
      }),
    );
    const wake = delegatedCompletionWakeDetail(
      tasks.map(({ id }) => id),
      tasks,
      () => "Board: claims src/module.ts, src/module.test.ts; handoffs 1234abc; overlaps —.",
    );
    assert.isAtMost(Buffer.byteLength(wake), 24 * 1024);
    const sections = wake.split("\n\n");
    assert.lengthOf(sections, tasks.length);
    for (const [index, child] of tasks.entries()) {
      assert.include(sections[index]!, taskReference(child.id));
      assert.isTrue(sections[index]!.endsWith(child.result!));
    }
  });

  it("never repeats a cheerful answer without the failed check that contradicts it", () => {
    const tasks = Array.from({ length: 100 }, (_, index) =>
      task({
        id: NodeId.make(`node:failing-task-${index}`),
        result: "Tests passed.",
        seen: {
          commands: 10,
          files: 2,
          commits: ["1234abc"],
          seconds: 217,
          check: { passed: false, command: `vp test src/module-${index}.test.ts` },
        },
      }),
    );
    const wake = delegatedCompletionWakeDetail(
      tasks.map(({ id }) => id),
      tasks,
      () => "Board: claims src/module.ts, src/module.test.ts; handoffs 1234abc; overlaps —.",
    );
    assert.isAtMost(Buffer.byteLength(wake), 24 * 1024);
    const cheerful = wake.split("\n\n").filter((section) => section.includes("Tests passed."));
    for (const section of cheerful) assert.include(section, "check FAILED");
    for (const child of tasks) assert.include(wake, taskReference(child.id));
  });

  it("keeps a late failed check ahead of routine details without moving the reports", () => {
    const tasks = Array.from({ length: 100 }, (_, index) =>
      task({
        id: NodeId.make(`node:checked-task-${index}`),
        result: "Tests passed.",
        seen: {
          commands: 10,
          files: 2,
          commits: ["1234abc"],
          seconds: 217,
          check: { passed: index !== 99, command: `vp test src/module-${index}.test.ts` },
        },
      }),
    );
    const wake = delegatedCompletionWakeDetail(
      tasks.map(({ id }) => id),
      tasks,
      () => "Board: claims src/module.ts, src/module.test.ts; handoffs 1234abc; overlaps —.",
    );
    assert.isAtMost(Buffer.byteLength(wake), 24 * 1024);
    const sections = wake.split("\n\n");
    assert.lengthOf(sections, tasks.length);
    assert.include(sections.at(-1)!, "App saw: check FAILED: vp test src/module-99.test.ts");
    for (const [index, child] of tasks.entries()) {
      assert.include(sections[index]!, taskReference(child.id));
      assert.include(sections[index]!, "Tests passed.");
    }
  });

  it("stays within 24 KiB for 32 children with long board headers without dropping any child or offset", () => {
    const report = "界".repeat(6_000);
    const crowded = Array.from({ length: 32 }, (_, index) =>
      task({
        id: NodeId.make(`crowded-${index}`),
        childThreadId: ThreadId.make(`thread:crowded-${index}`),
        result: report,
      }),
    );
    const wake = delegatedCompletionWakeDetail(
      crowded.map(({ id }) => id),
      crowded,
      () => `Board: claims src/${"界".repeat(195)}.ts; handoffs —; overlaps —.`,
    );
    assert.isAtMost(Buffer.byteLength(wake), 24 * 1024);
    assert.lengthOf([...wake.matchAll(/summaryOffset:0/gu)], crowded.length);
    for (const child of crowded) {
      const reference = taskReference(child.id);
      assert.include(wake, `task_status({taskId:"${reference}",summaryOffset:0})`);
    }
  });

  it("stays within 24 KiB at extreme fan-out without dropping any child or continuation offset", () => {
    const report = "r".repeat(18_000);
    const huge = Array.from({ length: 240 }, (_, index) =>
      task({
        id: NodeId.make(`fanout-${index}`),
        childThreadId: ThreadId.make(`thread:fanout-${index}`),
        result: report,
      }),
    );
    const wake = delegatedCompletionWakeDetail(
      huge.map(({ id }) => id),
      huge,
    );
    assert.isAtMost(Buffer.byteLength(wake), 24 * 1024);
    assert.lengthOf([...wake.matchAll(/summaryOffset:0/gu)], huge.length);
    for (const child of huge) {
      const reference = taskReference(child.id);
      assert.include(wake, `task_status({taskId:"${reference}",summaryOffset:0})`);
    }
  });

  it("names all of 400 subagents within 24 KiB, also without a report or started by the user", () => {
    const emptyTasks = Array.from({ length: 400 }, (_, index) =>
      task({
        id: NodeId.make(`node:delegated-task:lead:null-${index}`),
        result: null,
      }),
    );
    const nullWake = delegatedCompletionWakeDetail(
      emptyTasks.map(({ id }) => id),
      emptyTasks,
    );
    assert.isAtMost(Buffer.byteLength(nullWake), 24 * 1024);
    for (const { id } of emptyTasks) assert.include(nullWake, taskReference(id));

    const userTasks = Array.from({ length: 400 }, (_, index) =>
      task({
        id: NodeId.make(`node:delegated-task:lead:user-${index}`),
        createdBy: "user",
        result: "Done.",
      }),
    );
    const userWake = delegatedCompletionWakeDetail(
      userTasks.map(({ id }) => id),
      userTasks,
    );
    assert.isAtMost(Buffer.byteLength(userWake), 24 * 1024);
    assert.include(userWake, "t3_thread_read({threadId:<id>})");

    // A late failure still gets its own line, before the many that went well.
    const mixed = emptyTasks.map((child, index) =>
      index === 399 ? { ...child, status: "failed" as const } : child,
    );
    const mixedWake = delegatedCompletionWakeDetail(
      mixed.map(({ id }) => id),
      mixed,
    );
    assert.isAtMost(Buffer.byteLength(mixedWake), 24 * 1024);
    assert.match(mixedWake.split("\n", 1)[0]!, /FAILED/);
    assert.include(mixedWake.split("\n", 1)[0]!, taskReference(mixed[399]!.id));
  });
});

describe("what a subagent the user started reads on its first turn", () => {
  const thread = {
    createdBy: "user" as const,
    creationSource: "web" as const,
    lineage: {
      parentThreadId: leadThreadId,
      relationshipToParent: "subagent" as const,
      rootThreadId: leadThreadId,
    },
  };
  const first = { id: RunId.make("run:child:1"), ordinal: 1, startedAt: null };

  it("points it at the lead's chat for background", () => {
    assert.equal(
      userStartedSubagentNotice(thread, [first], first),
      "The user started this task from chat thread:lead. Read that chat with t3_thread_read when you need background.",
    );
  });

  it("says it once, also when a restart continues a first run that never started", () => {
    const continuation = { id: RunId.make("run:child:2"), ordinal: 2, startedAt: null };
    assert.isDefined(userStartedSubagentNotice(thread, [first, continuation], continuation));
    const later = { id: RunId.make("run:child:3"), ordinal: 3, startedAt: null };
    assert.isUndefined(
      userStartedSubagentNotice(thread, [{ ...first, startedAt: now }, continuation, later], later),
    );
  });

  it("says nothing to the lead's own subagents, forks or ordinary chats", () => {
    assert.isUndefined(
      userStartedSubagentNotice({ ...thread, createdBy: "agent" }, [first], first),
    );
    assert.isUndefined(
      userStartedSubagentNotice({ ...thread, creationSource: "provider" }, [first], first),
    );
    assert.isUndefined(
      userStartedSubagentNotice(
        { ...thread, lineage: { ...thread.lineage, relationshipToParent: "fork" } },
        [first],
        first,
      ),
    );
    assert.isUndefined(
      userStartedSubagentNotice(
        {
          ...thread,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: leadThreadId },
        },
        [first],
        first,
      ),
    );
  });
});
