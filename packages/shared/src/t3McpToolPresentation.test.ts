import { describe, expect, it } from "vite-plus/test";

import {
  resolveT3McpDispatch,
  readT3McpDispatch,
  T3_MCP_TOOL_NAMES,
  resolveT3McpToolSummaryAction,
  resolveT3McpToolPresentation,
} from "./t3McpToolPresentation.ts";

describe("resolveT3McpToolPresentation", () => {
  it("recognizes every T3 tool across provider prefixes and completion suffixes", () => {
    for (const tool of T3_MCP_TOOL_NAMES) {
      const presentation = resolveT3McpToolPresentation(tool);
      for (const prefix of [
        "mcp__t3-code__",
        "mcp__t3_code__",
        "mcp__t3code__",
        "T3-code.",
        "t3_code/",
        "t3code:",
        "mcp_t3-code_",
        "SSHCode ",
        "t3-code · ",
      ]) {
        expect(resolveT3McpToolPresentation(`${prefix}${tool} completed`), tool).toEqual(
          presentation,
        );
      }
      expect(resolveT3McpToolPresentation(`mcp__another-server__${tool}`), tool).toBeNull();
    }
  });
  it("pretty prints Claude and Cursor T3 MCP tool names", () => {
    expect(resolveT3McpToolPresentation("mcp__t3-code__t3_thread_read")).toEqual({
      displayName: "Read a chat",
      logo: "t3-code",
    });
  });

  it("pretty prints Codex T3 MCP tool names", () => {
    expect(resolveT3McpToolPresentation("t3-code.create_threads")).toEqual({
      displayName: "Create chats",
      logo: "t3-code",
    });
  });

  it("pretty prints thread metadata updates", () => {
    expect(resolveT3McpToolPresentation("mcp__t3-code__t3_thread_update")).toEqual({
      displayName: "Update chat details",
      logo: "t3-code",
    });
  });

  it("pretty prints bare T3 MCP toolkit names", () => {
    expect(resolveT3McpToolPresentation("list_scheduled_tasks")).toEqual({
      displayName: "List scheduled tasks",
      logo: "t3-code",
    });
  });

  it("labels team checks including the first and later pages", () => {
    const title = (input: unknown) =>
      resolveT3McpToolPresentation("task_status", input)?.displayName;
    for (const input of [{}, { team: true }, { team: 0 }, { team: 10 }])
      expect(title(input)).toBe("Check on the team");
    expect(title({ taskId: "draft" })).toBe("Check on a subagent");
  });

  it("distinguishes a one-time schedule, a recurring one and an edit", () => {
    const title = (input: unknown) =>
      resolveT3McpToolPresentation("t3-code.schedule_task", input)?.displayName;
    const schedule = { type: "once", runAt: "2027-01-15T14:30:00Z" };
    expect(title({ schedule })).toBe("Schedule a one-time task");
    expect(title({ schedule: { type: "fixed_time", timeOfDay: "09:00" } })).toBe(
      "Schedule a recurring task",
    );
    expect(title({ schedule, scheduledTaskId: "tomorrow" })).toBe("Update a scheduled task");
    expect(title({ schedule: { type: "webhook" } })).toBe("Schedule a task");
  });

  it("pretty prints worktree T3 MCP tool names", () => {
    expect(resolveT3McpToolPresentation("mcp__t3-code__t3_worktree_handoff")).toEqual({
      displayName: "Hand off a chat to its own worktree",
      logo: "t3-code",
    });
    expect(resolveT3McpToolPresentation("t3-code.t3_worktree_status")).toEqual({
      displayName: "Get the chat's worktree status",
      logo: "t3-code",
    });
  });

  it("pretty prints preview T3 MCP tool names", () => {
    expect(resolveT3McpToolPresentation("T3-code.preview_open")).toEqual({
      displayName: "Open a page in the preview browser",
      logo: "t3-code",
    });
    expect(resolveT3McpToolPresentation("mcp__t3-code__preview_status")).toEqual({
      displayName: "Get preview browser status",
      logo: "t3-code",
    });
  });

  it("matches the separator variants ACP registry agents emit", () => {
    for (const name of [
      "mcp_t3-code_delegate_task",
      "Run mcp_t3-code_delegate_task",
      "Running mcp_t3-code_delegate_task?",
      "t3_code:delegate_task",
      "t3code/delegate_task",
      "t3-code delegate_task",
      "SSHCode delegate_task",
      "t3-code__delegate_task",
    ]) {
      expect(resolveT3McpToolPresentation(name)?.displayName).toBe("Start a subagent");
    }
  });

  it("pretty prints computer-use T3 MCP tools across provider prefixes", () => {
    expect(resolveT3McpToolPresentation("Run mcp_t3-code_computer_status")).toEqual({
      displayName: "Check computer access",
      logo: "t3-code",
    });
    expect(resolveT3McpToolPresentation("mcp__t3-code__computer_screenshot")).toEqual({
      displayName: "Screenshot the app on the computer",
      logo: "t3-code",
    });
    expect(resolveT3McpToolSummaryAction("Run mcp_t3-code_computer_open")).toBe("computer");
    expect(resolveT3McpToolPresentation("Run schedule")).toBeNull();
    expect(resolveT3McpToolPresentation("Run manage_task")).toBeNull();
  });

  it("matches OpenCode 2's per-thread server names, whose thread ids hold underscores", () => {
    expect(
      resolveT3McpToolPresentation("t3-code-thread_opencode2-adapter_delegate_task")?.displayName,
    ).toBe("Start a subagent");
    expect(resolveT3McpToolPresentation("t3-code-thread_opencode2-adapter_not_a_tool")).toBeNull();
  });

  it("still resolves provider aliases that exceed the tool-name cache limit", () => {
    const tool = `t3-code-${"thread_segment_".repeat(24)}html_render`;
    expect(resolveT3McpToolPresentation(tool)).toEqual(resolveT3McpToolPresentation("html_render"));
  });

  it("keeps unknown MCP tools on the generic renderer path", () => {
    expect(resolveT3McpToolPresentation("mcp__github__search_issues")).toBeNull();
    expect(resolveT3McpToolPresentation("t3-code.not_a_real_tool")).toBeNull();
  });

  it("recognizes computer and workflow tools", () => {
    for (const tool of [
      "computer_status",
      "computer_open",
      "computer_snapshot",
      "computer_action",
      "computer_release",
      "computer_screenshot",
      "workflow",
    ]) {
      expect(resolveT3McpToolPresentation(`mcp_t3-code_${tool}`), tool).not.toBeNull();
    }
  });
});

it("renders retained tool names and merged actions with the same labels", () => {
  const groups = [
    [
      "preview_act",
      ["click", "type", "hover", "select", "drag", "upload", "press", "scroll"],
      "preview_",
    ],
    ["t3_queue", ["list", "read", "edit", "cancel", "reorder", "promote_to_steer"], "t3_queue_"],
  ] as const;
  for (const [tool, actions, prefix] of groups)
    for (const action of actions) {
      expect(resolveT3McpToolPresentation(`mcp__t3_code__${tool}`, { action })).toEqual(
        resolveT3McpToolPresentation(`${prefix}${action}`),
      );
    }
  for (const [action, old] of [
    ["fork", "t3_thread_fork"],
    ["merge_back", "t3_thread_merge_back"],
    ["status", "t3_thread_transfers"],
  ]) {
    expect(resolveT3McpToolPresentation("t3_thread_transfer", { action })).toEqual(
      resolveT3McpToolPresentation(old),
    );
  }
  expect(resolveT3McpToolSummaryAction("schedule_task", { scheduledTaskId: "schedule-1" })).toBe(
    "schedule-update",
  );
  expect(resolveT3McpToolSummaryAction("schedule_task", {})).toBe("schedule-create");
  expect(resolveT3McpToolSummaryAction("t3_thread_configure", {})).toBe("thread-configuration");
});

it("runs a prefixed deferred merge check and labels it without claiming the changes landed", () => {
  const input = { taskId: ["intro", "header"] };
  const request = { name: "mcp__t3-code__merge_task", args: input };
  expect(readT3McpDispatch(request)).toEqual({ name: "merge_task", input });
  expect(resolveT3McpDispatch("t3_tool", request)).toEqual({
    tool: "merge_task",
    input,
    lookup: false,
  });
  expect(resolveT3McpToolPresentation(request.name)?.displayName).toBe("Check a subagent merge");
});

it("reads a deferred call whose input is under another name or spread beside the tool's", () => {
  const read = (value: unknown) => resolveT3McpDispatch("t3_tool", value);
  const ran = { tool: "monitor_stop", input: { monitorId: "m1" }, lookup: false };
  for (const sent of [
    { name: "monitor_stop", input: { monitorId: "m1" } },
    { name: "monitor_stop", arguments: { monitorId: "m1" } },
    { name: "mcp__t3-code__monitor_stop", args: { monitorId: "m1" } },
    { name: "monitor_stop", monitorId: "m1" },
    '{"name":"monitor_stop","params":{"monitorId":"m1"}}',
  ])
    expect(read(sent)).toEqual(ran);
  expect(read({ name: "monitor_stop" })).toEqual({ ...ran, input: {}, lookup: true });
  expect(read({ name: "monitor_stop", input: null })).toMatchObject({ lookup: true });
  expect(read({ name: "someone_elses_tool", arguments: {} })).toBeUndefined();
  expect(read({ name: "t3_tool", arguments: {} })).toBeUndefined();
});
