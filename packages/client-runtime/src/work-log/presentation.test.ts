import { describe, expect, it } from "vite-plus/test";

import { ThreadId, TurnItemId, type OrchestrationV2TurnItem } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { T3_MCP_TOOL_NAMES } from "@t3tools/shared/t3McpToolPresentation";

import {
  contextCompactionLabel,
  latestThoughtParagraph,
  liveThoughtLine,
  liveToolActivityLabel,
  resolveViewedImageAsset,
  resolveWorkEntryToolPresentation,
  summarizeToolGroup,
  toolGroupAction,
  toolGroupSummaryKind,
  toolItemForDisplay,
  type WorkLogPresentationEntry,
  type WorkLogToolLifecycleStatus,
  isChatAttachmentImagePath,
  workEntryViewedImagePath,
  workEntryIndicatesToolFailure,
  workEntryDisplayIndicatesToolFailure,
  workEntryIndicatesToolSuccess,
} from "./presentation.js";

function commandItem(
  fields: Partial<Extract<OrchestrationV2TurnItem, { type: "command_execution" }>> = {},
): Extract<OrchestrationV2TurnItem, { type: "command_execution" }> {
  return {
    id: TurnItemId.make("command"),
    threadId: ThreadId.make("thread"),
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: null,
    completedAt: null,
    updatedAt: DateTime.makeUnsafe("2026-09-08T00:00:00.000Z"),
    type: "command_execution",
    input: 'rg "command not found"',
    exitCode: 0,
    ...fields,
  };
}

describe("workEntryIndicatesToolFailure", () => {
  const base = {
    id: "w1",
    createdAt: "2026-01-01T00:00:00.000Z",
    label: "Read",
  };

  it.each([
    [{ outputIndicatesFailure: true }, true],
    [{ output: "docs/log.md:ENOENT", outputIndicatesFailure: false }, false],
    [{ exitCode: 2, outputIndicatesFailure: false }, true],
    [{ exitCode: 2 }, true],
    [{ output: "sh: missing-command: command not found" }, true],
    [{ output: "Found 3 matches" }, false],
    [{ output: `${"x".repeat(32_768)} command not found` }, false],
    [{}, false],
  ] as const)(
    "preserves command failure state after removing displayed output: %j",
    (fields, failed) => {
      const structuredPayload = commandItem(fields);
      const entry: WorkLogPresentationEntry = {
        ...base,
        tone: "tool",
        itemType: "command_execution",
        toolLifecycleStatus: "completed",
        structuredPayload,
      };
      expect(workEntryDisplayIndicatesToolFailure(entry)).toBe(failed);
      expect(workEntryIndicatesToolSuccess(entry)).toBe(!failed);
      expect(JSON.stringify(toolItemForDisplay(structuredPayload))).not.toContain('"output":');
    },
  );

  it("is true for error tone", () => {
    expect(
      workEntryIndicatesToolFailure({
        ...base,
        tone: "error",
        detail: "nothing special",
      }),
    ).toBe(true);
  });

  it("is true when lifecycle says failed even if detail is empty", () => {
    expect(
      workEntryIndicatesToolFailure({
        ...base,
        tone: "tool",
        toolLifecycleStatus: "failed",
      }),
    ).toBe(true);
  });

  it("detects file-not-found style tool output with completed lifecycle", () => {
    expect(
      workEntryIndicatesToolFailure({
        ...base,
        tone: "tool",
        toolLifecycleStatus: "completed",
        detail: "File not found: C:\\foo\\nonexistent.ts",
      }),
    ).toBe(true);
  });

  it("detects glob no files and PowerShell command errors", () => {
    expect(
      workEntryIndicatesToolFailure({
        ...base,
        label: "Glob",
        tone: "tool",
        detail: "No files found",
      }),
    ).toBe(true);
    expect(
      workEntryIndicatesToolFailure({
        ...base,
        label: "Bash",
        tone: "tool",
        detail:
          "The term 'this_is_not_a_command' is not recognized as the name of a cmdlet, function, script file, or operable program.",
      }),
    ).toBe(true);
  });

  it("is false for successful completed tools", () => {
    expect(
      workEntryIndicatesToolFailure({
        ...base,
        tone: "tool",
        toolLifecycleStatus: "completed",
        detail: "Found 3 matching files",
      }),
    ).toBe(false);
  });

  it("does not treat error text in a command as rendered failure", () => {
    const entry = {
      ...base,
      label: "Ran command",
      tone: "tool",
      toolLifecycleStatus: "completed",
      command: 'rg "file not found"',
      detail: "Found 3 matches",
    } satisfies WorkLogPresentationEntry;

    expect(workEntryDisplayIndicatesToolFailure(entry)).toBe(false);
    // Older activities can store output in this field, so that path stays separate.
    expect(workEntryIndicatesToolFailure(entry)).toBe(true);
    expect(workEntryDisplayIndicatesToolFailure({ ...entry, detail: "File not found" })).toBe(true);
  });

  it.each([
    ["web_search", "tool", "node ENOENT no such file or directory"],
    ["file_search", "tool", "command not found"],
    ["reasoning", "thinking", "The log says file not found, so I look at the path first."],
    ["subagent", "tool", "Fixed: the script no longer ends with exit code 1."],
    ["approval_request", "tool", "Search the web for command not found"],
  ] as const)("does not read a %s's own words as a failure", (itemType, tone, detail) => {
    const entry = { ...base, tone, itemType, detail, toolLifecycleStatus: "completed" } as const;
    expect(workEntryDisplayIndicatesToolFailure(entry)).toBe(false);
    expect(workEntryIndicatesToolFailure(entry)).toBe(false);
    expect(workEntryDisplayIndicatesToolFailure({ ...entry, toolLifecycleStatus: "failed" })).toBe(
      true,
    );
  });

  it("does not count the approval of a step as one more tool", () => {
    const command = {
      ...base,
      tone: "tool",
      itemType: "command_execution",
      command: "pwd",
    } as const;
    const approval = {
      ...base,
      tone: "tool",
      itemType: "approval_request",
      requestKind: "command",
    } as const;
    expect(summarizeToolGroup([approval, command]).summary).toBe("Ran 1 command");
    expect(toolGroupSummaryKind([approval, command])).toBe("command");
    expect(summarizeToolGroup([approval]).summary).toBe("Used 1 tool");
  });

  it("treats successful tool rows as success candidates", () => {
    expect(
      workEntryIndicatesToolSuccess({
        ...base,
        tone: "tool",
        toolLifecycleStatus: "completed",
        detail: "ok",
      }),
    ).toBe(true);
    expect(
      workEntryIndicatesToolSuccess({
        ...base,
        tone: "tool",
        toolLifecycleStatus: "inProgress",
        detail: "…",
      }),
    ).toBe(false);
    expect(workEntryIndicatesToolSuccess({ ...base, tone: "thinking", detail: "…" })).toBe(false);
    expect(
      workEntryIndicatesToolSuccess({ ...base, tone: "tool", toolLifecycleStatus: "stopped" }),
    ).toBe(false);
    expect(
      workEntryIndicatesToolSuccess({ ...base, tone: "tool", toolLifecycleStatus: "idle" }),
    ).toBe(false);
  });

  it("does not run heuristics on non-tool info rows", () => {
    expect(
      workEntryIndicatesToolFailure({
        ...base,
        label: "Context compacted",
        tone: "info",
        detail: "File not found in conversation",
      }),
    ).toBe(false);
  });
});

describe("contextCompactionLabel", () => {
  it("says a compaction that was cut short did not compact", () => {
    const label = (
      status: OrchestrationV2TurnItem["status"],
      counts: { beforeTokenCount?: number; afterTokenCount?: number } = {},
    ) => contextCompactionLabel({ status, ...counts });

    expect(label("running")).toBe("Compacting context");
    expect(label("pending")).toBe("Compacting context");
    expect(label("completed")).toBe("Context compacted");
    expect(label("completed", { beforeTokenCount: 899_000, afterTokenCount: 19_000 })).toBe(
      "Context compacted 899K → 19K tokens",
    );
    // A restart cancels the running compaction and the next run starts it again.
    expect(label("cancelled", { beforeTokenCount: 899_000 })).toBe("Context compaction stopped");
    expect(label("interrupted")).toBe("Context compaction stopped");
    expect(label("failed")).toBe("Context compaction failed");
  });
});

describe("summarizeToolGroup", () => {
  const entry = (
    id: string,
    overrides: Partial<WorkLogPresentationEntry>,
  ): WorkLogPresentationEntry => ({
    id,
    createdAt: "2026-09-01T00:00:00Z",
    label: "Tool call",
    tone: "tool",
    ...overrides,
  });

  it("excludes reasoning from mixed tool counts and icons", () => {
    const thought = entry("thought", {
      itemType: "reasoning",
      tone: "thinking",
      detail: "Check the source",
    });
    const command = entry("command", { itemType: "command_execution", command: "vp test run" });
    expect(summarizeToolGroup([thought, command, { ...thought, id: "thought-2" }])).toEqual({
      summary: "Ran 1 command",
      hasFailure: false,
    });
    expect(toolGroupSummaryKind([thought, command])).toBe("command");
    expect(summarizeToolGroup([thought]).summary).toBe("Thought");
    expect(summarizeToolGroup([thought, { ...thought, id: "thought-2" }]).summary).toBe(
      "Thought (×2)",
    );
    expect(toolGroupSummaryKind([thought])).toBe("reasoning");
  });

  it("counts created threads alongside adjacent commands", () => {
    expect(
      summarizeToolGroup([
        entry("command", { itemType: "command_execution", command: "vp test run" }),
        entry("created", {
          itemType: "thread_created",

          label: "Created thread",
        }),
      ]).summary,
    ).toBe("Ran 1 command and created 1 chat");
  });

  it("does not count edits and commands that never happened", () => {
    type Status = NonNullable<WorkLogPresentationEntry["toolLifecycleStatus"]>;
    const edit = (file: string, status?: Status) =>
      entry(`${file}-${status}`, {
        itemType: "file_change",
        changedFiles: [file],
        ...(status === undefined ? {} : { toolLifecycleStatus: status }),
      });
    const command = (status: Status, fields: Parameters<typeof commandItem>[0] = {}) =>
      entry(`command-${status}`, {
        itemType: "command_execution",
        toolLifecycleStatus: status,
        structuredPayload: commandItem(fields),
      });
    const summary = (...entries: ReadonlyArray<WorkLogPresentationEntry>) =>
      summarizeToolGroup(entries).summary;

    expect(summary(edit("a", "failed"), edit("b", "declined"), edit("a", "failed"))).toBe(
      "Tried to change 2 files",
    );
    expect(summary(edit("a", "failed"), edit("b", "failed"), edit("a", "completed"))).toBe(
      "Changed 1 file",
    );
    expect(summary(edit("a", "inProgress"), edit("b", "stopped"), edit("c"))).toBe(
      "Changed 3 files",
    );
    expect(summary(command("declined"))).toBe("Tried to run 1 command");
    // Claude reports a refused call as failed and says why it never ran.
    expect(summary(command("failed", { toolNonExecutionKind: "user-rejected" }))).toBe(
      "Tried to run 1 command",
    );
    // A command that ended with an error did run.
    expect(summary(command("failed", { exitCode: 1 }), command("declined"))).toBe("Ran 1 command");
  });

  it("deduplicates named sources ahead of ordinary actions", () => {
    const source = { key: "browser-use:chrome", name: "Chrome", kind: "integration" as const };
    expect(
      summarizeToolGroup([
        entry("open", { label: "Open page", toolSource: source }),
        entry("inspect", { label: "Inspect page", toolSource: source }),
        entry("command", {
          label: "Ran command",
          itemType: "command_execution",
          command: "git status",
        }),
      ]).summary,
    ).toBe("Used Chrome integration and ran 1 command");
  });

  it.each([
    [["Foo", "Foo"], "Used Foo integration and ran 1 command"],
    [["Foo", "Bar", "Foo"], "Used Foo and Bar integrations and ran 1 command"],
  ] as const)(
    "uses the displayed source names for integration plurality: %j",
    (names, expected) => {
      expect(
        summarizeToolGroup([
          ...names.map((name, index) =>
            entry(`integration-${index}`, {
              toolSource: { key: `integration-${index}`, name, kind: "integration" },
            }),
          ),
          entry("command", {
            itemType: "command_execution",
            command: "git status",
          }),
        ]).summary,
      ).toBe(expected);
    },
  );

  it("omits the integration suffix for special browser and computer sources", () => {
    expect(
      summarizeToolGroup([
        entry("inspect", {
          label: "Inspect page",
          toolSource: { key: "browser-use", name: "Browser", kind: "browser" },
        }),
        entry("click", {
          label: "Click",
          toolSource: { key: "computer-use", name: "Computer Use", kind: "computer" },
        }),
      ]).summary,
    ).toBe("Used Browser and Computer Use");
  });

  it("names Computer Use once when native-app and fallback sources share its label", () => {
    expect(
      summarizeToolGroup([
        entry("inspect-app", {
          label: "Inspect app",
          toolSource: {
            key: "native-app:com.t3tools.t3code",
            name: "Computer Use",
            kind: "computer",
          },
        }),
        entry("failed-sky", {
          label: "Restrict the breakpoint to Git actions",
          toolSource: { key: "computer-use", name: "Computer Use", kind: "computer" },
        }),
      ]).summary,
    ).toBe("Used Computer Use");
  });
});

describe("resolveWorkEntryToolPresentation", () => {
  it("presents and summarizes every T3 tool using the same structured identity", () => {
    for (const tool of T3_MCP_TOOL_NAMES) {
      const entry: WorkLogPresentationEntry = {
        id: tool,
        createdAt: "2026-09-19T00:00:00.000Z",
        tone: "tool",
        label: "Custom provider title",
        toolData: { server: "t3-code", tool },
        toolLifecycleStatus: "completed",
        itemType: "dynamic_tool",
        toolSource: { key: "t3-code", name: "SSHCode", kind: "integration" },
      };
      const presentation = resolveWorkEntryToolPresentation(entry);
      expect(presentation, tool).not.toBeNull();
      expect(presentation?.displayName, tool).not.toContain(tool);
      const summary = summarizeToolGroup([entry]);
      expect(summary.summary, tool).not.toMatch(/Used (?:1 tool|SSHCode integration)/);
      expect(summary.hasFailure, tool).toBe(false);
      const failed = { ...entry, toolLifecycleStatus: "failed" as const };
      expect(resolveWorkEntryToolPresentation(failed)?.displayName, tool).toMatch(/^Failed to /);
      expect(summarizeToolGroup([failed]).hasFailure, tool).toBe(true);
      expect(summarizeToolGroup([failed]).summary, tool).toMatch(
        /^(?:Tried to |Asked for new chats)/,
      );
    }
  });

  it("presents merged calls with action-specific lifecycle labels", () => {
    for (const [name, input, expected] of [
      ["t3_queue", { action: "cancel" }, "Requested cancellation of a queued run"],
      ["t3_thread_configure", {}, "Read chat settings"],
      ["schedule_task", { scheduledTaskId: "schedule-1" }, "Updated a scheduled task"],
    ] as const) {
      expect(
        resolveWorkEntryToolPresentation({
          label: name,
          toolData: { input },
          toolLifecycleStatus: "completed",
        })?.displayName,
      ).toBe(expected);
    }
  });

  it.each([
    ["t3_project_list", "Listing projects", "Listed projects"],
    ["t3_project_clone", "Cloning a repository", "Cloned a repository"],
    ["t3_project_create", "Registering a project", "Registered a project"],
    ["t3_thread_launch", "Starting a project chat", "Started a project chat"],
    ["t3_queue_edit", "Editing a queued message", "Edited a queued message"],
    ["t3_pending_request_respond", "Answering pending questions", "Answered pending questions"],
    ["t3_thread_configure", "Setting the chat's model", "Set the chat's model"],
    ["t3_thread_fork", "Forking this chat", "Asked to fork this chat"],
    ["t3_thread_send_attachments", "Sending attachments", "Sent attachments"],
    ["run_scheduled_task_now", "Running a scheduled task", "Requested a run of a scheduled task"],
    ["t3_workflow_stop", "Stopping a workflow", "Requested a stop for a workflow"],
  ])("labels %s through its lifecycle", (tool, running, completed) => {
    expect(resolveWorkEntryToolPresentation({ label: `T3-code.${tool}` })?.displayName).toBe(
      running,
    );
    expect(
      resolveWorkEntryToolPresentation({
        label: `T3-code.${tool}`,
        toolLifecycleStatus: "completed",
      })?.displayName,
    ).toBe(completed);
  });

  it("summarizes workflow stop targets separately from their parent thread", () => {
    const entry = {
      id: "workflow-stop",
      createdAt: "2026-10-07T00:00:00.000Z",
      tone: "tool",
      label: "Custom title",
      itemType: "dynamic_tool",
      toolLifecycleStatus: "completed",
      toolData: {
        server: "t3-code",
        tool: "t3_workflow_stop",
        arguments: { threadId: "parent", subagentId: "workflow-1" },
        result: {},
      },
    } satisfies WorkLogPresentationEntry;
    expect(
      summarizeToolGroup([
        entry,
        entry,
        {
          ...entry,
          toolData: {
            ...entry.toolData,
            arguments: { threadId: "parent", subagentId: "workflow-2" },
          },
        },
        {
          ...entry,
          toolData: {
            ...entry.toolData,
            tool: "t3_thread_interrupt",
            arguments: { threadId: "parent" },
          },
        },
      ]),
    ).toEqual({
      summary: "Requested stops for 2 workflows and requested interrupts for 1 chat",
      hasFailure: false,
    });
  });

  it("summarizes project tools from MCP arguments and results without claiming failed effects", () => {
    const entry: WorkLogPresentationEntry = {
      id: "clone",
      createdAt: "2026-09-19T00:00:00.000Z",
      tone: "tool",
      label: "Custom title",
      itemType: "dynamic_tool",
      toolLifecycleStatus: "completed",
      toolData: {
        server: "t3-code",
        tool: "t3_project_clone",
        arguments: { url: "https://github.com/acme/repo" },
        result: { cwd: "/tmp/repo" },
      },
    };
    const list = { ...entry, toolData: { server: "t3-code", tool: "t3_project_list" } };
    expect(summarizeToolGroup([list, entry])).toEqual({
      summary: "Listed projects 1 time and cloned 1 repository",
      hasFailure: false,
    });
    const failed = {
      ...entry,
      toolData: { toolName: "T3-code.t3_project_clone", rawOutput: { isError: true } },
    };
    expect(summarizeToolGroup([entry, failed])).toEqual({
      summary: "Cloned 1 repository",
      hasFailure: true,
    });
  });

  it("does not summarize a foreign structured identity as T3 work", () => {
    const entry: WorkLogPresentationEntry = {
      id: "foreign",
      createdAt: "2026-09-19T00:00:00.000Z",
      tone: "tool",
      label: "t3_project_clone",
      toolLifecycleStatus: "completed",
      toolData: { server: "another-server", tool: "t3_project_clone" },
    };
    expect(summarizeToolGroup([entry]).summary).toBe("Used 1 tool");
  });

  it("shows returned MCP errors as failures even in the live activity row", () => {
    const entry: WorkLogPresentationEntry = {
      id: "clone",
      createdAt: "2026-09-19T00:00:00.000Z",
      tone: "tool",
      label: "T3-code.t3_project_clone",
      toolLifecycleStatus: "inProgress",
      itemType: "dynamic_tool",
      toolData: { output: { isError: true } },
    };
    expect(resolveWorkEntryToolPresentation(entry)?.displayName).toBe(
      "Failed to clone a repository",
    );
    expect(workEntryDisplayIndicatesToolFailure(entry)).toBe(true);
    expect(workEntryIndicatesToolSuccess(entry)).toBe(false);
    const childFailure = {
      ...entry,
      label: "T3-code.task_status",
      toolLifecycleStatus: "completed" as const,
      toolData: { output: { taskId: "child", status: "failed", summary: "command not found" } },
    };
    expect(workEntryDisplayIndicatesToolFailure(childFailure)).toBe(false);
    expect(workEntryIndicatesToolSuccess(childFailure)).toBe(true);
  });
  it.each([
    "mcp__t3-code__preview_click",
    "mcp__t3_code__preview_click",
    "mcp__t3code__preview_click",
    "T3-code.preview_click",
    "t3-code · preview_click completed",
    "t3_code/preview_click",
    "preview_click",
  ])("recognizes browser tool names across providers: %s", (label) => {
    expect(resolveWorkEntryToolPresentation({ label })).toEqual({
      displayName: "Clicking in the preview browser",
      icon: "browser",
    });
  });

  it("labels device tools with the device icon", () => {
    expect(
      resolveWorkEntryToolPresentation({
        label: "mcp__t3-code__device_open",
        toolLifecycleStatus: "completed",
      }),
    ).toEqual({ displayName: "Opened a device in the Device panel", icon: "device" });
    expect(resolveWorkEntryToolPresentation({ label: "t3-code · device_screenshot" })).toEqual({
      displayName: "Taking a screenshot of the device",
      icon: "device",
    });
  });

  it("uses structured MCP identity when the provider supplies a custom title", () => {
    expect(
      resolveWorkEntryToolPresentation({
        label: "Tool call complete",
        toolTitle: "Inspect the current page",
        toolData: { server: "t3-code", tool: "preview_snapshot", result: { title: "Example" } },
      }),
    ).toEqual({ displayName: "Taking a snapshot of the preview page", icon: "browser" });
  });

  it.each([
    ["inProgress", "Clicking in the preview browser"],
    ["completed", "Clicked in the preview browser"],
    ["failed", "Failed to click in the preview browser"],
    ["declined", "Declined to click in the preview browser"],
    ["stopped", "Stopped clicking in the preview browser"],
    ["unknown", "Clicking in the preview browser"],
  ] as const)("describes the tool's own %s state", (toolLifecycleStatus, displayName) => {
    expect(
      resolveWorkEntryToolPresentation({
        label: "T3-code.preview_click",
        toolLifecycleStatus: toolLifecycleStatus as WorkLogToolLifecycleStatus,
      }),
    ).toEqual({ displayName, icon: "browser" });
  });

  it.each([
    ["t3_workflow_stop", "Cancelled stopping a workflow"],
    ["unwatch_pull_request", "Cancelled stopping watching a pull request"],
  ])("does not say that %s stopped stopping", (tool, displayName) => {
    expect(
      resolveWorkEntryToolPresentation({
        label: `T3-code.${tool}`,
        toolLifecycleStatus: "stopped",
      })?.displayName,
    ).toBe(displayName);
  });

  it("uses the summary's state only when the provider omitted a lifecycle status", () => {
    const entry = { label: "T3-code.preview_click" };
    expect(resolveWorkEntryToolPresentation(entry, "inProgress")?.displayName).toBe(
      "Clicking in the preview browser",
    );
    expect(resolveWorkEntryToolPresentation(entry, "completed")?.displayName).toBe(
      "Clicked in the preview browser",
    );
    expect(
      resolveWorkEntryToolPresentation({ ...entry, toolLifecycleStatus: "completed" }, "inProgress")
        ?.displayName,
    ).toBe("Clicked in the preview browser");
    expect(
      resolveWorkEntryToolPresentation({ ...entry, toolLifecycleStatus: "failed" }, "completed")
        ?.displayName,
    ).toBe("Failed to click in the preview browser");
  });

  it.each([
    ["preview_type", "Typing in the preview browser", "Typed in the preview browser"],
    [
      "preview_set_appearance",
      "Setting preview browser appearance",
      "Set preview browser appearance",
    ],
    [
      "preview_snapshot",
      "Taking a snapshot of the preview page",
      "Took a snapshot of the preview page",
    ],
    [
      "preview_recording_stop",
      "Stopping recording the preview browser",
      "Stopped recording the preview browser",
    ],
    ["t3_thread_read", "Reading a chat", "Read a chat"],
    ["t3_thread_send", "Sending to a chat", "Sent to a chat"],
    [
      "t3_worktree_handoff",
      "Handing off a chat to its own worktree",
      "Handed off a chat to its own worktree",
    ],
  ])("preserves verb forms and the rest of %s's label", (tool, running, completed) => {
    const entry = { label: `t3-code.${tool}` };
    expect(
      resolveWorkEntryToolPresentation({ ...entry, toolLifecycleStatus: "inProgress" })
        ?.displayName,
    ).toBe(running);
    expect(
      resolveWorkEntryToolPresentation({ ...entry, toolLifecycleStatus: "completed" })?.displayName,
    ).toBe(completed);
  });

  it("keeps T3 branding for non-browser tools and falls back to the original tool label", () => {
    expect(
      resolveWorkEntryToolPresentation({
        label: "mcp__t3_code__task_status",
        toolTitle: "Check the child task",
      }),
    ).toEqual({ displayName: "Checking on a subagent", icon: "t3-code" });
  });

  it("does not brand unknown tools or another server's matching tool name", () => {
    for (const label of [
      "mcp__github__preview_click",
      "t3-code.unknown_tool",
      "t3-code.toString",
      "Search files",
    ]) {
      expect(resolveWorkEntryToolPresentation({ label })).toBeNull();
    }
    expect(
      resolveWorkEntryToolPresentation({
        label: "preview_click",
        toolData: { server: "another-server", tool: "preview_click" },
      }),
    ).toBeNull();
  });
});

describe("browser group summaries", () => {
  const summarizeGroupLabel = (entries: ReadonlyArray<WorkLogPresentationEntry>) =>
    summarizeToolGroup(entries).summary;
  const browserEntry: WorkLogPresentationEntry = {
    id: "browser",
    createdAt: "2026-09-01T00:00:00Z",
    label: "MCP tool call",
    toolData: { server: "t3-code", tool: "preview_click" },
    itemType: "dynamic_tool",
    toolLifecycleStatus: "completed",
    tone: "tool",
  };
  const commandEntry: WorkLogPresentationEntry = {
    id: "command",
    createdAt: "2026-09-01T00:00:00Z",
    label: "Ran command",
    command: "/bin/bash -lc 'vp test run'",
    itemType: "command_execution",
    toolLifecycleStatus: "completed",
    tone: "tool",
  };

  it.each([1, 18])("counts %s browser calls separately from generic tools", (count) => {
    const entries = Array.from({ length: count }, (_, index) => ({
      ...browserEntry,
      toolCallId: `browser-${index}`,
    }));
    expect(summarizeGroupLabel(entries)).toBe(
      `Used browser ${count} ${count === 1 ? "time" : "times"}`,
    );
    expect(toolGroupSummaryKind(entries)).toBe("browser");
  });

  it("combines command and browser counts in a single sentence", () => {
    const entries = [
      ...Array.from({ length: 4 }, () => commandEntry),
      ...Array.from({ length: 15 }, () => browserEntry),
    ];
    expect(summarizeGroupLabel(entries)).toBe("Ran 4 commands and used browser 15 times");
    expect(toolGroupSummaryKind(entries)).toBe("mixed");
  });

  it("names the read when a group contains reads, edits, and commands", () => {
    const read: WorkLogPresentationEntry = {
      ...browserEntry,
      label: "Read notes.txt",
      toolData: { toolName: "Read", input: { file_path: "notes.txt" } },
    };
    const edit: WorkLogPresentationEntry = {
      ...commandEntry,
      itemType: "file_change",
      changedFiles: ["notes.txt"],
    };
    expect(toolGroupAction(read)).toBe("read");
    expect(summarizeGroupLabel([read, edit, commandEntry, commandEntry])).toBe(
      "Read 1 file, changed 1 file, and ran 2 commands",
    );
  });

  it("counts a file read in several parts once", () => {
    const read = (path: string, offset: number): WorkLogPresentationEntry => ({
      ...browserEntry,
      label: "Read",
      toolData: { toolName: "Read", input: { file_path: path, offset, limit: 200 } },
    });
    const parts = [read("src/a.ts", 0), read("src/a.ts", 200), read("src/a.ts", 400)];
    expect(summarizeGroupLabel(parts)).toBe("Read 1 file");
    expect(summarizeGroupLabel([...parts, read("src/b.ts", 0), commandEntry])).toBe(
      "Read 2 files and ran 1 command",
    );
    // An ACP agent names the file in its locations; a read that names no file counts as one.
    const acp = (locations: ReadonlyArray<{ path: string }>): WorkLogPresentationEntry => ({
      ...browserEntry,
      label: "Read File",
      toolData: { kind: "read", rawInput: {}, locations },
    });
    expect(
      summarizeGroupLabel([acp([{ path: "a.ts" }]), acp([{ path: "a.ts" }]), acp([]), acp([])]),
    ).toBe("Read 3 files");
  });

  it("preserves first-seen action ordering alongside non-browser tools", () => {
    expect(
      summarizeGroupLabel([
        browserEntry,
        commandEntry,
        {
          ...browserEntry,
          toolData: { server: "t3-code", tool: "task_status" },
        },
      ]),
    ).toBe("Used browser 1 time, ran 1 command, and performed 1 other action");
  });

  it("recognizes Claude browser identity without treating script metadata as a shell command", () => {
    expect(
      summarizeGroupLabel([
        {
          ...browserEntry,
          command: "node inspect-page.js",
          toolData: { toolName: "mcp__t3_code__preview_evaluate" },
        },
      ]),
    ).toBe("Used browser 1 time");
  });

  it("keeps foreign tools and web searches out of the browser count", () => {
    expect(
      summarizeGroupLabel([
        browserEntry,
        {
          ...browserEntry,
          label: "preview_click",
          toolData: { server: "another-server", tool: "preview_click" },
        },
        {
          id: "search",
          createdAt: "2026-09-01T00:00:00Z",
          label: "Search",
          tone: "tool",
          itemType: "web_search",
        },
      ]),
    ).toBe("Used browser 1 time, searched the web 1 time, and performed 1 other action");
  });

  it("keeps browser screenshots in the browser count while preserving their image path", () => {
    const entry = { ...browserEntry, viewedImagePath: "/workspace/page.png" };
    expect(summarizeGroupLabel([entry])).toBe("Used browser 1 time");
    expect(workEntryViewedImagePath(entry)).toBe("/workspace/page.png");
  });

  it("does not classify a generated image file as a read", () => {
    const item: OrchestrationV2TurnItem = {
      id: TurnItemId.make("generated"),
      threadId: ThreadId.make("thread"),
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: "Generated image",
      startedAt: null,
      completedAt: null,
      updatedAt: DateTime.makeUnsafe("2026-09-08T00:00:00.000Z"),
      type: "dynamic_tool",
      toolName: "image_gen",
      input: {},
      viewedImagePath: "/workspace/generated.png",
    };
    const entry: WorkLogPresentationEntry = {
      id: "generated",
      createdAt: "2026-01-01T00:00:00Z",
      label: "Generated image",
      tone: "tool",
      itemType: "dynamic_tool",
      structuredPayload: item,
      viewedImagePath: "/workspace/generated.png",
    };
    expect(toolGroupAction(entry)).toBe("other");
    expect(workEntryViewedImagePath(entry)).toBe("/workspace/generated.png");
  });
});

describe("workEntryViewedImagePath", () => {
  const entry = {
    id: "entry-1",
    createdAt: "2026-01-01T00:00:00Z",
    label: "Read",
    tone: "tool",
  } as const;

  it("returns a single image path from supported read entries", () => {
    expect(
      workEntryViewedImagePath({ ...entry, requestKind: "file-read", detail: " assets/a.png " }),
    ).toBe("assets/a.png");
    expect(
      workEntryViewedImagePath({
        ...entry,
        itemType: "dynamic_tool",
        toolTitle: "Read file",
        detail: "C:\\workspace\\a.webp",
      }),
    ).toBe("C:\\workspace\\a.webp");
    expect(
      workEntryViewedImagePath({
        ...entry,
        itemType: "dynamic_tool",
        detail: 'Read: {"file_path":"truncated..."}',
        viewedImagePath: " /workspace/reference image.webp ",
      }),
    ).toBe("/workspace/reference image.webp");
  });

  it("omits an image whose read failed", () => {
    expect(
      workEntryViewedImagePath({
        ...entry,
        itemType: "dynamic_tool",
        viewedImagePath: "/workspace/missing.png",
        toolLifecycleStatus: "failed",
      }),
    ).toBeNull();
  });

  it("rejects non-image, multi-line, and non-read details", () => {
    expect(
      workEntryViewedImagePath({ ...entry, requestKind: "file-read", detail: "a.txt" }),
    ).toBeNull();
    expect(
      workEntryViewedImagePath({ ...entry, requestKind: "file-read", detail: "a.png\nb.png" }),
    ).toBeNull();
    expect(workEntryViewedImagePath({ ...entry, detail: "a.png" })).toBeNull();
  });
});

describe("toolGroupAction", () => {
  it("groups legacy Claude image reads with other reads", () => {
    expect(
      toolGroupAction({
        id: "legacy-read",
        createdAt: "2026-09-01T00:00:00Z",
        label: "Tool call",
        tone: "tool",
        itemType: "dynamic_tool",
        viewedImagePath: "/workspace/reference.png",
      }),
    ).toBe("read");
  });

  it("groups Claude Read and Grep from toolName, not file contents", () => {
    expect(
      toolGroupAction({
        id: "read",
        createdAt: "2026-09-01T00:00:00Z",
        label: "Read",
        tone: "tool",
        itemType: "dynamic_tool",
        toolTitle: "Read",
        toolData: { input: { file_path: "src/env.ts" } },
        structuredPayload: {
          type: "dynamic_tool",
          toolName: "Read",
          input: { file_path: "src/env.ts" },
        } as NonNullable<WorkLogPresentationEntry["structuredPayload"]>,
      }),
    ).toBe("read");
    expect(
      toolGroupAction({
        id: "grep",
        createdAt: "2026-09-01T00:00:00Z",
        label: "Grep",
        tone: "tool",
        itemType: "dynamic_tool",
        toolTitle: "Grep",
        toolData: { input: { pattern: "TODO", path: "apps/web" } },
        structuredPayload: {
          type: "dynamic_tool",
          toolName: "Grep",
          input: { pattern: "TODO", path: "apps/web" },
        } as NonNullable<WorkLogPresentationEntry["structuredPayload"]>,
      }),
    ).toBe("code-search");
  });
});

describe("resolveViewedImageAsset", () => {
  const threadId = ThreadId.make("thread-1");

  it("preserves literal percent escapes, hashes and question marks in tool paths", () => {
    const path = "/workspace/sessions/%2FUsers%2Fme/shot #1?/1.jpg";
    expect(resolveViewedImageAsset(path, { threadId, workspaceRoot: "/workspace" })).toEqual({
      resource: { _tag: "media-file", threadId, path },
      alt: "1.jpg",
      srcFragment: "",
    });
    expect(
      resolveViewedImageAsset("file:///workspace/some%20shot.png", { threadId })?.resource.path,
    ).toBe("/workspace/some shot.png");
  });

  it("serves t3 attachment paths in place like any other host path", () => {
    const path = "/Users/demo/.t3/dev/attachments/11111111-1111-4111-8111-111111111111.png";
    expect(resolveViewedImageAsset(path, { threadId, workspaceRoot: "/workspace" })).toEqual({
      resource: { _tag: "media-file", threadId, path },
      alt: "11111111-1111-4111-8111-111111111111.png",
      srcFragment: "",
    });
  });

  it("normalizes workspace image sources", () => {
    expect(
      resolveViewedImageAsset("screens/logo.svg?v=2#mark", {
        threadId,
        workspaceRoot: "/workspace",
      }),
    ).toEqual({
      resource: {
        _tag: "media-file",
        threadId,
        path: "/workspace/screens/logo.svg",
      },
      alt: "logo.svg",
      srcFragment: "#mark",
    });
    expect(resolveViewedImageAsset("https://example.com/logo.png", { threadId })).toBeNull();
  });
});

describe("pull request tool presentation", () => {
  it.each([
    [{ watching: false, state: "merged" }, "PR #42 already merged"],
    [{ watching: false, state: "closed" }, "PR #42 already closed"],
    [{ watching: false }, "Did not watch 1 pull request"],
  ])("does not claim a watch when watch_pull_request returns %j", (output, displayName) => {
    expect(
      resolveWorkEntryToolPresentation({
        label: "mcp__t3-code__watch_pull_request",
        toolLifecycleStatus: "completed",
        toolData: {
          server: "t3-code",
          tool: "watch_pull_request",
          arguments: { number: 42 },
          result: output,
        },
      }),
    ).toMatchObject({ displayName, icon: "pull-request" });
  });

  it.each([
    "mcp__t3-code__link_pull_request",
    "mcp__t3_code__link_pull_request",
    "T3-code · link_pull_request",
    "t3code/link_pull_request",
    "link_pull_request",
  ])("recognizes the native linking tool: %s", (label) => {
    const entry: WorkLogPresentationEntry = {
      id: "link",
      createdAt: "2026-09-10T00:00:00.000Z",
      label,
      tone: "tool",
      toolLifecycleStatus: "completed",
    };
    expect(resolveWorkEntryToolPresentation(entry)).toMatchObject({
      displayName: "Linked a pull request",
      icon: "pull-request",
    });
    expect(toolGroupAction(entry)).toBe("link-pr");
  });

  it.each([
    ["inProgress", "Linking PR #42"],
    ["completed", "Linked PR #42"],
    ["failed", "Failed to link PR #42"],
    ["declined", "Declined to link PR #42"],
    ["stopped", "Stopped linking PR #42"],
  ] as const)("describes the target and %s status", (toolLifecycleStatus, displayName) => {
    expect(
      resolveWorkEntryToolPresentation({
        label: "MCP tool call",
        toolTitle: "Custom title",
        toolLifecycleStatus,
        toolData: {
          server: "t3-code",
          tool: "link_pull_request",
          arguments: { url: "https://github.com/acme/web/pull/42" },
        },
      })?.displayName,
    ).toBe(displayName);
  });

  it("recognizes unlink targets supplied as repository and number", () => {
    expect(
      resolveWorkEntryToolPresentation({
        label: "MCP tool call",
        toolLifecycleStatus: "completed",
        toolData: {
          toolName: "mcp__t3-code__unlink_pull_request",
          rawInput: { repository: "acme/web", number: 42 },
        },
      }),
    ).toMatchObject({ displayName: "Unlinked PR #42", icon: "pull-request", action: "unlink-pr" });
  });

  it("summarizes native PR work separately from ordinary tools and integration metadata", () => {
    const link: WorkLogPresentationEntry = {
      id: "link",
      createdAt: "2026-09-10T00:00:00.000Z",
      label: "T3-code · link_pull_request",
      tone: "tool",
      itemType: "dynamic_tool",
      toolLifecycleStatus: "completed",
      toolSource: { key: "t3-code", name: "SSHCode", kind: "integration" },
    };
    const list: WorkLogPresentationEntry = {
      ...link,
      label: "T3-code · list_thread_pull_requests",
    };
    expect(summarizeToolGroup([link, link, list]).summary).toBe(
      "Linked 2 pull requests and checked linked pull requests",
    );
    expect(summarizeToolGroup([{ ...link, label: "T3-code · unlink_pull_request" }]).summary).toBe(
      "Unlinked 1 pull request",
    );
    expect(toolGroupSummaryKind([link, link, list])).toBe("pull-request");
    expect(summarizeToolGroup([list, list]).summary).toBe("Checked linked pull requests 2 times");
    expect(
      resolveWorkEntryToolPresentation({ label: "mcp__another-server__link_pull_request" }),
    ).toBeNull();
  });
});

describe("device group summaries", () => {
  const deviceEntry = (tool: string): WorkLogPresentationEntry => ({
    id: tool,
    createdAt: "2026-09-10T00:00:00.000Z",
    label: "MCP tool call",
    toolData: { server: "t3-code", tool },
    itemType: "dynamic_tool",
    toolLifecycleStatus: "completed",
    tone: "tool",
  });

  it.each(["device_list", "device_open", "device_screenshot", "device_close"])(
    "recognizes %s as device controls",
    (tool) => {
      const entry = deviceEntry(tool);
      expect(summarizeToolGroup([entry]).summary).toBe("Used device controls 1 time");
      expect(toolGroupSummaryKind([entry])).toBe("device");
    },
  );

  it("summarizes device calls alongside shell commands", () => {
    expect(
      summarizeToolGroup([
        {
          id: "command",
          createdAt: "2026-09-10T00:00:00.000Z",
          label: "Ran command",
          itemType: "command_execution",
          command: "pwd",
          tone: "tool",
        },
        deviceEntry("device_list"),
        deviceEntry("device_open"),
      ]).summary,
    ).toBe("Ran 1 command and used device controls 2 times");
  });

  it("recognizes Claude tool names and preserves screenshot previews", () => {
    const entry = {
      ...deviceEntry("device_screenshot"),
      toolData: { toolName: "mcp__t3_code__device_screenshot" },
      viewedImagePath: "/workspace/device.png",
    };
    expect(summarizeToolGroup([entry]).summary).toBe("Used device controls 1 time");
    expect(workEntryViewedImagePath(entry)).toBe("/workspace/device.png");
  });

  it("does not classify another server's tools as T3 device controls", () => {
    expect(
      summarizeToolGroup([
        {
          ...deviceEntry("device_open"),
          toolData: { server: "another-server", tool: "device_open" },
        },
      ]).summary,
    ).toBe("Used 1 tool");
  });
});

describe("liveThoughtLine", () => {
  it("keeps the first sentence, including a closing quote", () => {
    expect(
      liveThoughtLine(
        'Found the cause: the repo has no commits, so `git worktree add` fails with "invalid reference: main." Now checking the UI.',
      ),
    ).toBe(
      'Found the cause: the repo has no commits, so git worktree add fails with "invalid reference: main."',
    );
  });

  it("does not cut at dots inside file names or long dashes", () => {
    expect(
      liveThoughtLine("I read ThreadLaunchService.ts \u2014 it skips the fetch. Next step."),
    ).toBe("I read ThreadLaunchService.ts \u2014 it skips the fetch.");
  });

  it("uses a bold-only opening line as the whole line", () => {
    expect(
      liveThoughtLine("**Narrowing dispatch files**\n\nI should check the adapter. Then more."),
    ).toBe("Narrowing dispatch files");
    expect(liveThoughtLine("**Narrowing dispatch files**\r\n\r\nI should check the adapter.")).toBe(
      "Narrowing dispatch files",
    );
  });

  it("returns unpunctuated text whole and flattens markdown", () => {
    expect(liveThoughtLine("- Checking [the docs](https://x.dev) for **limits**")).toBe(
      "Checking the docs for limits",
    );
    expect(liveThoughtLine("This is *really* ~~not~~ _fine_ in snake_case_names.")).toBe(
      "This is really not fine in snake_case_names.",
    );
    expect(liveThoughtLine("   ")).toBe("");
  });

  it("keeps multiplication signs", () => {
    expect(liveThoughtLine("3 * 4 * 5 is 60. Next step.")).toBe("3 * 4 * 5 is 60.");
  });

  it("does not end at an abbreviation", () => {
    expect(liveThoughtLine("Let me check e.g. the queue file. Then the rest.")).toBe(
      "Let me check e.g. the queue file.",
    );
    expect(liveThoughtLine("The cache, i.e. the map, is stale. Next step.")).toBe(
      "The cache, i.e. the map, is stale.",
    );
  });
});

describe("latestThoughtParagraph", () => {
  it("follows the thought to its latest paragraph, as plain text", () => {
    expect(
      latestThoughtParagraph(
        "Let me think about the metric first.\n\nThe horizon sits at **r = 2M**.\n \n- Then `lensing`.\n",
      ),
    ).toBe("Then lensing.");
    expect(latestThoughtParagraph("One paragraph. Two sentences.")).toBe(
      "One paragraph. Two sentences.",
    );
    expect(latestThoughtParagraph("Read [page.tsx](app/(auth)/page.tsx) and [b.ts](b")).toBe(
      "Read page.tsx and b.ts",
    );
    expect(latestThoughtParagraph("Done.\n\n   \n")).toBe("Done.");
    expect(latestThoughtParagraph("First.\r\n\r\nNewest.\r\n  \r\n")).toBe("Newest.");
    expect(latestThoughtParagraph("")).toBe("");
  });
});

it.each([
  ["inProgress", "Reading https://x.com/jack/status/20"],
  ["completed", "Read https://x.com/jack/status/20"],
  ["failed", "Failed to read https://x.com/jack/status/20"],
] as const)(
  "shows an X post's target in the existing %s tool row",
  (toolLifecycleStatus, displayName) => {
    expect(
      resolveWorkEntryToolPresentation({
        label: "MCP tool call",
        toolLifecycleStatus,
        toolData: {
          server: "t3-code",
          tool: "read_x_post",
          arguments: { url: "https://x.com/jack/status/20" },
        },
      }),
    ).toEqual({ displayName, icon: "x-logo" });
  },
);

it("shows the X URL from a structured provider payload", () => {
  expect(
    resolveWorkEntryToolPresentation({
      label: "MCP tool call",
      toolLifecycleStatus: "completed",
      structuredPayload: {
        ...commandItem(),
        type: "dynamic_tool",
        toolName: "t3-code.read_x_post",
        input: { url: "https://x.com/jack/status/20" },
      },
    })?.displayName,
  ).toBe("Read https://x.com/jack/status/20");
});

it("shows what an X search looked for in its tool row", () => {
  expect(
    resolveWorkEntryToolPresentation({
      label: "MCP tool call",
      toolLifecycleStatus: "completed",
      toolData: { server: "t3-code", tool: "search_x", arguments: { query: "from:xai grok" } },
    }),
  ).toEqual({ displayName: "Searched X: from:xai grok", icon: "x-logo" });
});

it("keeps Grok's native X searches separate from web searches when the query arrives", () => {
  const search = (title: string, query?: string): WorkLogPresentationEntry => ({
    id: title,
    createdAt: "2026-11-10T00:00:00Z",
    label: title,
    tone: "tool",
    itemType: "web_search",
    toolLifecycleStatus: query ? "completed" : "inProgress",
    structuredPayload: {
      ...commandItem(),
      type: "web_search",
      title,
      status: query ? "completed" : "running",
      ...(query ? { patterns: [query] } : {}),
    },
  });
  const pending = search("X search");
  const done = search("X search: conversation_id:42", "conversation_id:42");
  const web = search("Web search: X search", "X search");
  expect(liveToolActivityLabel(pending, true)).toBe("Searching X");
  expect(resolveWorkEntryToolPresentation(done)).toEqual({
    displayName: "Searched X: conversation_id:42",
    icon: "x-logo",
  });
  expect(toolGroupSummaryKind([pending, done])).toBe("x");
  expect(summarizeToolGroup([done, web]).summary).toBe(
    "Searched X 1 time and searched the web 1 time",
  );
});

it("groups X rows under the X mark, not the browser", () => {
  expect(
    toolGroupAction({
      id: "x-search",
      createdAt: "2026-11-10T00:00:00Z",
      label: "MCP tool call",
      tone: "tool",
      toolLifecycleStatus: "completed",
      toolData: { server: "t3-code", tool: "search_x", arguments: { query: "from:xai grok" } },
    }),
  ).toBe("x");
});

it("presents and groups Antigravity Run mcp_t3-code_computer_* calls under computer", () => {
  const entry: WorkLogPresentationEntry = {
    id: "agy-computer-status",
    createdAt: "2026-11-23T00:00:00Z",
    label: "Run mcp_t3-code_computer_status",
    toolTitle: "Run mcp_t3-code_computer_status",
    tone: "tool",
    itemType: "dynamic_tool",
    toolLifecycleStatus: "completed",
    structuredPayload: {
      ...commandItem(),
      type: "dynamic_tool",
      toolName: "Run mcp_t3-code_computer_status",
      title: "Run mcp_t3-code_computer_status",
      input: { includeApps: true },
    },
  };
  expect(resolveWorkEntryToolPresentation(entry)).toEqual({
    displayName: "Checked computer access",
    icon: "computer",
  });
  expect(toolGroupAction(entry)).toBe("computer");
  expect(summarizeToolGroup([entry])).toEqual({
    summary: "Used computer controls 1 time",
    hasFailure: false,
  });
});

describe("isChatAttachmentImagePath", () => {
  it("matches images the server stored as chat attachments", () => {
    const id = "11111111-1111-4111-8111-111111111111-22222222-2222-4222-8222-222222222222";
    expect(isChatAttachmentImagePath(`/Users/me/.t3/userdata/attachments/${id}.png`)).toBe(true);
    expect(isChatAttachmentImagePath(`/Users/me/.t3/userdata/attachments/${id}.original.png`)).toBe(
      true,
    );
    expect(
      isChatAttachmentImagePath(
        "C:\\Users\\me\\.t3\\userdata\\attachments\\import-claudeagent-0123abcd-22222222-2222-4222-8222-222222222222-jpg.jpg",
      ),
    ).toBe(true);
  });

  it("leaves other images alone", () => {
    expect(isChatAttachmentImagePath("/repo/screenshots/home.png")).toBe(false);
    expect(isChatAttachmentImagePath("/repo/attachments/photo.png")).toBe(false);
    expect(
      isChatAttachmentImagePath("/repo/assets/thread-22222222-2222-4222-8222-222222222222.png"),
    ).toBe(false);
  });
});

describe("liveToolActivityLabel", () => {
  it("does not claim a command has started while it waits for approval", () => {
    const label = (status: "pending" | "running", command = "git status") =>
      liveToolActivityLabel(
        {
          id: "command",
          createdAt: "2026-09-08T00:00:00.000Z",
          label: "Ran command",
          tone: "tool",
          itemType: "command_execution",
          command,
          toolLifecycleStatus: "inProgress",
          structuredPayload: commandItem({ status, input: command }),
        },
        true,
      );
    expect(label("pending")).toBe("Waiting to run git");
    expect(label("pending", "")).toBe("Waiting to run command");
    expect(label("running")).toBe("Running git");
  });

  const { type: _type, input: _input, exitCode: _exitCode, ...item } = commandItem();
  const entry = (
    structuredPayload: OrchestrationV2TurnItem,
    toolLifecycleStatus: WorkLogToolLifecycleStatus,
  ): WorkLogPresentationEntry => ({
    id: "search",
    createdAt: "2026-09-08T00:00:00.000Z",
    label: "Searched files",
    tone: "tool",
    itemType: structuredPayload.type === "dynamic_tool" ? "dynamic_tool" : "file_search",
    toolLifecycleStatus,
    structuredPayload,
  });
  const grep: OrchestrationV2TurnItem = {
    ...item,
    type: "dynamic_tool",
    toolName: "Grep",
    input: { pattern: "TODO", path: "apps/web" },
  };

  it.each([
    [{ ...item, type: "file_search", title: "Searched index", pattern: "index" }, "index"],
    [{ ...item, type: "file_search", pattern: "index" }, "index"],
    [grep, "TODO in web"],
  ] satisfies ReadonlyArray<readonly [OrchestrationV2TurnItem, string]>)(
    "says a search is still running until it is done",
    (payload, target) => {
      expect(liveToolActivityLabel(entry(payload, "inProgress"), true)).toBe(`Searching ${target}`);
      expect(liveToolActivityLabel(entry(payload, "completed"), true) ?? "").not.toMatch(
        /^Searching/u,
      );
    },
  );

  it("leaves a program's own title alone", () => {
    const own = { ...item, type: "file_search", title: "Look for callers", pattern: "x" } as const;
    expect(liveToolActivityLabel(entry(own, "inProgress"), true)).toBe("Look for callers");
  });
});
