import { describe, expect, it } from "vite-plus/test";

import { delegatedTaskHandle } from "@t3tools/shared/delegatedTaskHandle";

import {
  delegationCallsShownAsCards,
  summarizeT3ToolCalls,
  type T3ToolSummaryCall,
} from "./t3ToolSummary.ts";

function completed(input: unknown, output?: unknown): T3ToolSummaryCall {
  return { input, output, outcome: "completed" };
}

describe("summarizeT3ToolCalls", () => {
  it("summarizes scheduled history reads and webhook previews", () => {
    expect(summarizeT3ToolCalls("schedule-history", [completed({ id: "task-1" })]).label).toBe(
      "Read scheduled task history 1 time",
    );
    expect(summarizeT3ToolCalls("webhook-preview", [completed({ id: "task-1" })]).label).toBe(
      "Previewed webhook prompts 1 time",
    );
  });
  it("counts monitors by identity across idempotent retries", () => {
    const first = completed({ clientRequestId: "first" }, { monitorId: "monitor:1" });
    expect(
      summarizeT3ToolCalls("monitor-start", [
        first,
        first,
        completed({}, { monitorId: "monitor:2" }),
      ]),
    ).toEqual({ label: "Started 2 monitors", failedCount: 0 });
    const stop = completed({ monitorId: "monitor:1" }, { stopped: true });
    expect(summarizeT3ToolCalls("monitor-stop", [stop, stop]).label).toBe("Stopped 1 monitor");
  });

  it("counts registered projects, repository destinations, and accepted thread launches", () => {
    expect(
      summarizeT3ToolCalls("project-create", [
        completed({}, { id: "project-1" }),
        completed({}, { id: "project-1" }),
        completed({}, { id: "project-2" }),
      ]).label,
    ).toBe("Registered 2 projects");
    expect(
      summarizeT3ToolCalls("project-clone", [
        completed({}, { cwd: "/tmp/first" }),
        completed({}, { cwd: "/tmp/second" }),
      ]).label,
    ).toBe("Cloned 2 repositories");
    expect(
      summarizeT3ToolCalls("thread-create", [
        completed({}, { threadId: "launched-thread", status: "preparing" }),
      ]).label,
    ).toBe("Created 1 chat");
  });

  it("reports review guides by outcome, and a call where none started as a failure", () => {
    const guides = (...outcomes: ReadonlyArray<string>) => ({
      guides: outcomes.map((outcome, index) => ({ number: index + 1, outcome })),
    });
    expect(
      summarizeT3ToolCalls("write-pr-guides", [
        completed({}, guides("started", "running", "failed")),
      ]),
    ).toEqual({ label: "Started 2 review guides, 1 failed", failedCount: 1 });
    const allFailed = summarizeT3ToolCalls("write-pr-guides", [
      completed({}, guides("failed", "failed")),
    ]);
    expect(allFailed.label).toBe("Could not start 2 review guides");
    expect(allFailed.failedCount).toBe(2);
  });

  it.each([
    ["queue-read", "Read 1 queued message"],
    ["queue-edit", "Edited 1 queued message"],
    ["queue-cancel", "Requested cancellation of 1 queued run"],
    ["queue-reorder", "Reordered 1 queued run"],
    ["queue-steer", "Requested steering with 1 queued message"],
  ] as const)("deduplicates the queued run target for %s", (action, label) => {
    expect(
      summarizeT3ToolCalls(action, [
        completed({ queuedRunId: "queued-1" }),
        completed({ queuedRunId: "queued-1" }),
        { input: { queuedRunId: "queued-2" }, output: undefined, outcome: "unfinished" },
      ]),
    ).toEqual({ label, failedCount: 0 });
  });

  it("counts answered requests rather than pretending every request contains one question", () => {
    expect(
      summarizeT3ToolCalls("question-respond", [
        completed({ requestId: "request-1", answers: { one: ["Yes"], two: ["No"] } }),
        completed({ requestId: "request-1" }),
        completed({ requestId: "request-2" }),
      ]).label,
    ).toBe("Answered 2 pending question requests");
  });

  it("counts attachments in distinct messages and falls back when attachment counts are missing", () => {
    const first = completed(
      { threadId: "thread-1", attachments: [{ id: "one" }, { id: "two" }] },
      { messageId: "message-1", threadId: "thread-1" },
    );
    const second = completed(
      { threadId: "thread-2", attachments: [{ id: "one" }] },
      { messageId: "message-2", threadId: "thread-2" },
    );
    expect(summarizeT3ToolCalls("attachment-send", [first, first, second])).toEqual({
      label: "Sent 3 attachments to 2 chats",
      failedCount: 0,
    });
    expect(
      summarizeT3ToolCalls("attachment-send", [first, completed({ threadId: "thread-1" })]).label,
    ).toBe("Sent attachments to 1 chat 2 times");
  });

  it("keeps repeated manual runs separate and describes asynchronous controls as requests", () => {
    expect(
      summarizeT3ToolCalls("schedule-run", [
        completed({ taskId: "schedule-1" }, { lastRunStatus: "running" }),
        completed({ taskId: "schedule-1" }, { lastRunStatus: "skipped" }),
      ]).label,
    ).toBe("Requested 2 scheduled task runs");
    expect(
      summarizeT3ToolCalls("thread-fork", [completed({}, { targetThreadId: "fork", sequence: 3 })])
        .label,
    ).toBe("Requested 1 chat fork");
    expect(
      summarizeT3ToolCalls("thread-merge", [
        completed({ targetThreadId: "parent" }, { sequence: 4 }),
      ]).label,
    ).toBe("Requested 1 context merge");
  });

  it.each([
    "WorktreeMcpFailure",
    "DeviceOperationError",
    "PreviewAutomationExecutionError",
    "PullRequestOperationError",
  ])("treats a returned %s as a failed call even if the provider says completed", (_tag) => {
    const output = [
      {
        type: "content",
        content: { type: "text", text: JSON.stringify({ _tag, message: "Unavailable" }) },
      },
    ];
    expect(summarizeT3ToolCalls("browser", [completed({}, output)])).toEqual({
      label: "Tried to use browser 1 time",
      failedCount: 1,
    });
  });
  it("counts messages and distinct destinations across delivery modes, deduplicating retries", () => {
    const calls = Array.from({ length: 5 }, (_, i) =>
      completed(
        { threadId: `thread-${i % 2}`, mode: ["auto", "queue", "steer", "restart"][i % 4] },
        { messageId: `message-${i}`, threadId: `thread-${i % 2}` },
      ),
    );
    expect(summarizeT3ToolCalls("thread-send", [...calls, calls[0]!])).toEqual({
      label: "Sent 5 messages to 2 chats",
      failedCount: 0,
    });
  });

  it("reads provider result envelopes without treating JSON in the message as result data", () => {
    const result = { messageId: "message-1", threadId: "actual-thread" };
    const json = JSON.stringify(result);
    const outputs = [
      result,
      { structuredContent: result },
      [{ type: "text", text: json }],
      { content: [{ text: { text: json } }], isError: false },
      json,
    ];
    const calls = outputs.map((output) =>
      completed(
        {
          toolName: "t3_thread_send",
          args: { threadId: "input-thread", message: '{"threadId":"fake"}' },
        },
        output,
      ),
    );
    expect(summarizeT3ToolCalls("thread-send", calls).label).toBe("Sent 1 message to 1 chat");
    expect(
      summarizeT3ToolCalls("thread-send", [
        completed({ toolName: "t3_thread_send", args: { threadId: "input-thread" } }),
        completed({ threadId: "input-thread" }),
      ]).label,
    ).toBe("Sent 2 messages to 1 chat");
  });

  it("falls back to message counts when a destination is missing or a result is malformed", () => {
    expect(
      summarizeT3ToolCalls("thread-send", [
        completed({ threadId: "known" }),
        completed({ message: '{"threadId":"not-a-destination"}' }, "{truncated"),
        completed(undefined, "Message sent"),
      ]).label,
    ).toBe("Sent 3 messages");
  });

  it("counts batch-created threads, excludes rollbacks, and deduplicates returned thread IDs", () => {
    const threads = Array.from({ length: 4 }, (_, i) => ({
      threadId: `thread-${i}`,
      status: "running",
    }));
    expect(
      summarizeT3ToolCalls("thread-create", [
        completed(
          {},
          { threads: [...threads, { threadId: "rolled-back", status: "rolled_back" }] },
        ),
        completed({}, { threadId: "thread-0", status: "running" }),
      ]).label,
    ).toBe("Created 4 chats");
    expect(
      summarizeT3ToolCalls("thread-create", [
        completed({ threads: [{ title: "Requested, not confirmed" }] }),
      ]).label,
    ).toBe("Asked for new chats 1 time");
  });

  it("excludes failed and unfinished sends even if the provider reports completed", () => {
    const calls: T3ToolSummaryCall[] = [
      completed({ threadId: "success" }, { messageId: "ok", threadId: "success" }),
      completed(
        { threadId: "failed" },
        { isError: true, structuredContent: { threadId: "failed" } },
      ),
      completed({ threadId: "failed" }, [
        { type: "text", text: JSON.stringify({ _tag: "OrchestratorMcpFailure" }) },
      ]),
      { input: { threadId: "cancelled" }, output: undefined, outcome: "unfinished" },
    ];
    expect(summarizeT3ToolCalls("thread-send", calls)).toEqual({
      label: "Sent 1 message to 1 chat",
      failedCount: 2,
    });
    expect(summarizeT3ToolCalls("thread-send", [calls[1]!])).toEqual({
      label: "Tried to send 1 message to 1 chat",
      failedCount: 1,
    });
  });

  it("does not confuse a child's failure or wait timeout with failure of the orchestration call", () => {
    const failedChild = { taskId: "task-1", status: "failed", summary: "command not found" };
    expect(
      summarizeT3ToolCalls("delegate", [completed({}, failedChild), completed({}, failedChild)]),
    ).toEqual({
      label: "Started 1 subagent",
      failedCount: 0,
    });
    expect(
      summarizeT3ToolCalls(
        "task-status",
        Array.from({ length: 4 }, () => completed({ taskId: "task-1" }, failedChild)),
      ).label,
    ).toBe("Checked on subagents 4 times");
    expect(
      summarizeT3ToolCalls("thread-wait", [
        completed({ threadId: "thread-1" }, { threadId: "thread-1", timedOut: true }),
      ]),
    ).toEqual({
      label: "Waited on 1 chat",
      failedCount: 0,
    });
  });

  it("describes control requests without claiming that a thread stopped or a task was deleted", () => {
    expect(
      summarizeT3ToolCalls("thread-interrupt", [
        completed(
          { threadId: "thread-1" },
          { threadId: "thread-1", status: "interrupt_requested" },
        ),
      ]).label,
    ).toBe("Requested interrupts for 1 chat");
    expect(
      summarizeT3ToolCalls("task-cancel", [
        completed({ taskId: "task-1" }, { taskId: "task-1", status: "cancel_requested" }),
      ]).label,
    ).toBe("Asked to stop 1 subagent");
    expect(
      summarizeT3ToolCalls("schedule-delete", [
        completed(
          { scheduledTaskId: "schedule-1" },
          { scheduledTaskId: "schedule-1", deleted: false },
        ),
      ]).label,
    ).toBe("Requested deletion of 1 scheduled task");
  });

  it("counts workflow stop requests by coordinator and excludes failed requests", () => {
    const first = completed({ threadId: "parent", subagentId: "workflow-1" }, {});
    const failed = completed({ threadId: "parent", subagentId: "workflow-3" }, { isError: true });
    expect(
      summarizeT3ToolCalls("workflow-stop", [
        first,
        first,
        completed({ threadId: "parent", subagentId: "workflow-2" }, {}),
        failed,
      ]),
    ).toEqual({ label: "Requested stops for 2 workflows", failedCount: 1 });
    expect(summarizeT3ToolCalls("workflow-stop", [failed])).toEqual({
      label: "Tried to stop 1 workflow",
      failedCount: 1,
    });
  });
});

it("summarizes X post reads and failures", () => {
  expect(summarizeT3ToolCalls("x-post-read", [completed({ url: "20" })])).toEqual({
    label: "Read 1 X post",
    failedCount: 0,
  });
  expect(
    summarizeT3ToolCalls("x-post-read", [
      { input: { url: "20" }, output: undefined, outcome: "failed" },
    ]),
  ).toEqual({ label: "Tried to read 1 X post", failedCount: 1 });
});

it("summarizes X searches", () => {
  expect(summarizeT3ToolCalls("x-search", [completed({ query: "from:xai" })])).toEqual({
    label: "Searched X 1 time",
    failedCount: 0,
  });
});

it("keeps failed X searches in the count when a later attempt succeeds", () => {
  const input = { query: "blue sky" };
  expect(
    summarizeT3ToolCalls("x-search", [
      { input, outcome: "failed", output: undefined },
      completed(input, { isError: true }),
      completed(input, { posts: "One result" }),
    ]),
  ).toEqual({ label: "Tried to search X 3 times (2 failed)", failedCount: 2 });
});

it("summarizes computer and workflow tools", () => {
  expect(summarizeT3ToolCalls("computer", [completed({})])).toEqual({
    label: "Used computer controls 1 time",
    failedCount: 0,
  });
  expect(summarizeT3ToolCalls("workflow", [completed({ action: "list" })])).toEqual({
    label: "Managed agent teams 1 time",
    failedCount: 0,
  });
});

it("reports when a pull request watch did not start", () => {
  expect(
    summarizeT3ToolCalls("watch-pr", [
      completed({ number: 12 }, { watching: false, state: "merged" }),
    ]),
  ).toEqual({ label: "Did not watch 1 pull request", failedCount: 0 });
  expect(
    summarizeT3ToolCalls("watch-pr", [
      completed({ number: 12 }, { watching: true }),
      completed({ number: 13 }, { watching: false, state: "closed" }),
    ]),
  ).toEqual({ label: "Watching 1 of 2 pull requests", failedCount: 0 });
});

describe("delegationCallsShownAsCards", () => {
  const longId = "subagent-0123456789-abcdef";
  const card = (runId: string, subagentId: string, childThreadId: string | null = null) =>
    ({ kind: "card", runId, subagentId, childThreadId }) as const;
  const call = (
    runId: string,
    extra: { failed?: boolean; taskId?: string; childThreadId?: string } = {},
  ) => ({ kind: "call", runId, failed: extra.failed ?? false, ...extra }) as const;

  it("matches a call to the card its returned handle names, in any run", () => {
    const shown = delegationCallsShownAsCards([
      call("run-1", { taskId: delegatedTaskHandle(longId) }),
      card("run-2", longId),
    ]);
    expect([...shown]).toEqual([0]);
  });

  it("matches calls without output to unclaimed cards of their own run", () => {
    const shown = delegationCallsShownAsCards([
      call("run-1"),
      call("run-1"),
      card("run-1", "a"),
      call("run-2"),
      card("run-3", "b"),
    ]);
    // Two calls, one card in run-1: only one row can be represented by a card.
    expect([...shown]).toEqual([0]);
  });

  it("lets id matches claim their cards before calls without output", () => {
    const shown = delegationCallsShownAsCards([
      call("run-1"),
      call("run-1", { childThreadId: "thread-b" }),
      card("run-1", "a"),
      card("run-1", "b", "thread-b"),
    ]);
    expect([...shown].sort()).toEqual([0, 1]);
  });

  it("keeps failed calls as rows even when a card exists", () => {
    const shown = delegationCallsShownAsCards([
      call("run-1", { failed: true }),
      card("run-1", "a"),
    ]);
    expect(shown.size).toBe(0);
  });

  it("keeps a call whose output names a child the feed doesn't have", () => {
    const shown = delegationCallsShownAsCards([
      call("run-1", { taskId: "gone" }),
      card("run-1", "a"),
    ]);
    expect(shown.size).toBe(0);
  });

  it("keeps every call when the feed has no cards", () => {
    expect(delegationCallsShownAsCards([call("run-1"), null, undefined]).size).toBe(0);
  });
});
