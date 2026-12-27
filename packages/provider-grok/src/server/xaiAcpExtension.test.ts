import { it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect } from "vite-plus/test";

import {
  XAiExitPlanModeRequest,
  XAI_EMPTY_PLAN_MARKDOWN,
  xAiGoalReport,
  xAiReplyStartsWork,
  xAiWorkflowReport,
  isGrokPlanMarkdownPath,
  extractXAiExitPlanMarkdown,
  extractGrokPlanMarkdownFromToolCallData,
  extractXAiAcpBackgroundToolMutation,
  extractXAiAcpSubagentEndNotice,
  extractXAiAcpSubagentUpdate,
  extractXAiAskUserQuestions,
  extractXAiBackgroundTaskCompletion,
  extractXAiKilledBackgroundTasks,
  extractXAiMonitorTaskId,
  isGenericAcpToolTitle,
  isXAiMonitorTool,
  isXAiPersistentMonitor,
  makeXAiAskUserQuestionResponse,
  makeXAiPromptCompletionRuntime,
  normalizeXAiAcpToolCallState,
  registerXAiMcpServerStatus,
  registerXAiBackgroundTaskTracking,
  registerXAiSessionUpdates,
  resolveXAiAcpToolTitle,
  xAiBackgroundTaskLifecycleMutation,
  xAiPromptCompleteFromSessionUpdate,
  xAiSubagentFinishedNotice,
  XAiAskUserQuestionRequest,
} from "./xaiAcpExtension.ts";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  type AcpToolCallState,
  extractMcpToolCallIdentity,
  mergeToolCallState,
  parseSessionUpdateEvent,
} from "@t3tools/provider-acp/server/runtimeModel";
import { compactDynamicToolOutput, htmlRenderFromToolItem } from "@t3tools/shared/toolOutput";

const decodeXAiAskUserQuestionRequest = Schema.decodeUnknownSync(XAiAskUserQuestionRequest);

describe("xAiPromptCompleteFromSessionUpdate", () => {
  it("maps live turn_completed snake_case payloads", () => {
    expect(
      xAiPromptCompleteFromSessionUpdate({
        sessionId: "019f4428-4bf1-7e52-b7c6-c29b506543b1",
        update: {
          sessionUpdate: "turn_completed",
          prompt_id: "t3-xai-prompt-1",
          stop_reason: "end_turn",
        },
      }),
    ).toEqual({
      sessionId: "019f4428-4bf1-7e52-b7c6-c29b506543b1",
      promptId: "t3-xai-prompt-1",
      stopReason: "end_turn",
    });
  });

  it("ignores non-turn updates and task-completed prompt ids", () => {
    expect(
      xAiPromptCompleteFromSessionUpdate({
        sessionId: "root",
        update: { sessionUpdate: "hook_execution", prompt_id: "t3-xai-prompt-1" },
      }),
    ).toBeNull();
    expect(
      xAiPromptCompleteFromSessionUpdate({
        sessionId: "root",
        update: {
          sessionUpdate: "turn_completed",
          prompt_id: "task-completed-call-abc",
          stop_reason: "end_turn",
        },
      }),
    ).toBeNull();
    expect(
      xAiPromptCompleteFromSessionUpdate({
        sessionId: "root",
        update: { sessionUpdate: "turn_completed", stop_reason: "end_turn" },
      }),
    ).toBeNull();
  });
});

// Runs a recorded Grok tool_call_update through the adapter's parse path.
function parseRecordedToolCallUpdate(update: Record<string, unknown>): AcpToolCallState {
  const [event] = parseSessionUpdateEvent({
    sessionId: "01a0d660-c1bb-7842-91a3-02d91dc8b0d2",
    update,
  } as Parameters<typeof parseSessionUpdateEvent>[0]).events;
  if (event?._tag !== "ToolCallUpdated") throw new Error("expected a tool call update");
  return event.toolCall;
}

describe("XAiAcpExtension", () => {
  it("recognizes Grok Task starts as native subagents", () => {
    expect(
      extractXAiAcpSubagentUpdate({
        toolCallId: "task-1",
        title: "Task",
        status: "inProgress",
        data: {
          rawInput: {
            description: "Explore server architecture",
            prompt: "Audit apps/server.",
            subagent_type: "generalPurpose",
            model: "composer-2.5-fast",
          },
        },
      }),
    ).toEqual({
      nativeTaskId: "task-1",
      prompt: "Audit apps/server.",
      title: "Explore server architecture",
      model: "composer-2.5-fast",
      nativeType: "generalPurpose",
      status: "running",
      childSessionId: null,
      result: null,
      suppressNormalTool: true,
    });
  });

  it("extracts Grok child session lineage from completed Task output", () => {
    expect(
      extractXAiAcpSubagentUpdate({
        toolCallId: "task-1",
        title: "Task",
        status: "completed",
        data: {
          rawInput: {
            description: "Explore server architecture",
            prompt: "Audit apps/server.",
            subagent_type: "generalPurpose",
          },
          rawOutput: {
            type: "Text",
            text: [
              "Server audit complete.",
              "",
              "Agent ID: 019f0220-e192-7c41-9e9d-b406bc3459c8 (resume supported)",
            ].join("\n"),
          },
        },
      }),
    ).toEqual({
      nativeTaskId: "task-1",
      prompt: "Audit apps/server.",
      title: "Explore server architecture",
      model: null,
      nativeType: "generalPurpose",
      status: "completed",
      childSessionId: "019f0220-e192-7c41-9e9d-b406bc3459c8",
      result: "Server audit complete.",
      suppressNormalTool: true,
    });
  });

  it("keeps async spawn_subagent ACKs running and binds subagent_id", () => {
    expect(
      extractXAiAcpSubagentUpdate({
        toolCallId: "call-spawn-1",
        title: "spawn_subagent",
        status: "completed",
        data: {
          rawInput: {
            description: "Demo subagent wait and ls",
            prompt: "Wait then ls.",
            subagent_type: "general-purpose",
          },
          rawOutput: {
            type: "Text",
            text: [
              "Subagent started in background.",
              "subagent_id: 019f44a6-4820-7402-925d-bc862ee711dd",
              "type: general-purpose",
              "description: Demo subagent wait and ls",
              "",
              'Use get_command_or_subagent_output with task_ids=["019f44a6-4820-7402-925d-bc862ee711dd"] and timeout_ms to wait for results.',
            ].join("\n"),
          },
        },
      }),
    ).toEqual({
      nativeTaskId: "call-spawn-1",
      prompt: "Wait then ls.",
      title: "Demo subagent wait and ls",
      model: null,
      nativeType: "general-purpose",
      status: "running",
      childSessionId: "019f44a6-4820-7402-925d-bc862ee711dd",
      result: null,
      suppressNormalTool: true,
    });
  });

  it("extracts camelCase subagentType as nativeType for research cards", () => {
    expect(
      extractXAiAcpSubagentUpdate({
        toolCallId: "task-explore-1",
        title: "Task",
        status: "inProgress",
        data: {
          rawInput: {
            description: "Search docs",
            prompt: "Find API limits.",
            subagentType: "explore",
          },
        },
      }),
    ).toMatchObject({
      nativeTaskId: "task-explore-1",
      nativeType: "explore",
    });
  });

  it("hydrates subagent completion from get_command_or_subagent_output", () => {
    expect(
      extractXAiAcpSubagentUpdate({
        toolCallId: "call-get-1",
        title: "get_command_or_subagent_output",
        status: "completed",
        data: {
          rawInput: {
            task_ids: ["019f44a6-4820-7402-925d-bc862ee711dd"],
            timeout_ms: 30000,
          },
          rawOutput: {
            type: "Text",
            text: [
              "=== Task 019f44a6-4820-7402-925d-bc862ee711dd ===",
              "Status: completed",
              "Exit Code: 0",
              "",
              "=== Output ===",
              "SUBAGENT_MARKER: 35 entries",
            ].join("\n"),
          },
        },
      }),
    ).toEqual({
      nativeTaskId: "call-get-1",
      prompt: "",
      title: null,
      model: null,
      status: "completed",
      childSessionId: "019f44a6-4820-7402-925d-bc862ee711dd",
      result: "SUBAGENT_MARKER: 35 entries",
      suppressNormalTool: true,
    });
  });

  it("attributes multi-task get_output envelopes to the result task_id", () => {
    expect(
      extractXAiAcpSubagentUpdate({
        toolCallId: "call-get-multi",
        title: "get_command_or_subagent_output",
        status: "completed",
        data: {
          rawInput: {
            task_ids: [
              "019f44a6-4820-7402-925d-bc862ee711dd",
              "019f44b0-1b73-7f32-bb1b-1ff696f536e3",
            ],
            timeout_ms: 30000,
          },
          rawOutput: {
            type: "TaskOutput",
            Result: {
              task_id: "019f44b0-1b73-7f32-bb1b-1ff696f536e3",
              status: "completed",
              exit_code: 0,
              output: "SECOND_SUB_DONE\n",
            },
          },
        },
      }),
    ).toMatchObject({
      childSessionId: "019f44b0-1b73-7f32-bb1b-1ff696f536e3",
      status: "completed",
      result: "SECOND_SUB_DONE",
    });
  });

  it("does not treat a subagent_id mentioned in result text as the completed identity", () => {
    const requestedTaskId = "019f44a6-4820-7402-925d-bc862ee711dd";
    const mentionedTaskId = "019f44b0-1b73-7f32-bb1b-1ff696f536e3";
    const toolCall = {
      toolCallId: "call-get-mentioned-id",
      title: "get_command_or_subagent_output",
      status: "completed" as const,
      data: {
        rawInput: {
          variant: "TaskOutput",
          task_ids: [requestedTaskId],
        },
        rawOutput: {
          type: "TaskOutput",
          Result: {
            status: "completed",
            exit_code: 0,
            output: `Audited subagent_id: ${mentionedTaskId}; no issues found.`,
          },
        },
      },
    };

    expect(extractXAiAcpSubagentUpdate(toolCall)).toMatchObject({
      childSessionId: requestedTaskId,
      status: "completed",
    });
    expect(extractXAiBackgroundTaskCompletion(toolCall)).toEqual([
      {
        taskId: requestedTaskId,
        status: "completed",
        appendOutput: `Audited subagent_id: ${mentionedTaskId}; no issues found.`,
      },
    ]);
  });

  it("hydrates structured ACP TaskOutput tool envelopes", () => {
    expect(
      extractXAiAcpSubagentUpdate({
        toolCallId: "call-get-2",
        title: "[subagent:general-purpose] Sleep then return SUBAGENT_DONE (019f44b0)",
        status: "completed",
        data: {
          rawInput: {
            variant: "TaskOutput",
            task_ids: ["019f44b0-1b73-7f32-bb1b-1ff696f536e3"],
            timeout_ms: 20000,
          },
          rawOutput: {
            type: "TaskOutput",
            Result: {
              task_id: "019f44b0-1b73-7f32-bb1b-1ff696f536e3",
              status: "completed",
              exit_code: 0,
              output:
                "SUBAGENT_DONE\n\n<subagent_meta>id=019f44b0-1b73-7f32-bb1b-1ff696f536e3</subagent_meta>\n",
            },
          },
        },
      }),
    ).toEqual({
      nativeTaskId: "call-get-2",
      prompt: "",
      title: null,
      model: null,
      status: "completed",
      childSessionId: "019f44b0-1b73-7f32-bb1b-1ff696f536e3",
      result: "SUBAGENT_DONE",
      suppressNormalTool: true,
    });
  });

  it("does not leak raw machine tags when get_output is only meta/result blocks", () => {
    const metaOnlyToolCall = {
      toolCallId: "call-get-meta-only",
      title: "get_command_or_subagent_output",
      status: "completed" as const,
      data: {
        rawInput: {
          variant: "TaskOutput",
          task_ids: ["019f44b0-1b73-7f32-bb1b-1ff696f536e3"],
          timeout_ms: 20000,
        },
        rawOutput: {
          type: "TaskOutput",
          Result: {
            task_id: "019f44b0-1b73-7f32-bb1b-1ff696f536e3",
            status: "completed",
            exit_code: 0,
            output:
              "<subagent_meta>id=019f44b0-1b73-7f32-bb1b-1ff696f536e3</subagent_meta>\n<subagent_result>done</subagent_result>\n",
          },
        },
      },
    };
    expect(extractXAiAcpSubagentUpdate(metaOnlyToolCall)).toEqual({
      nativeTaskId: "call-get-meta-only",
      prompt: "",
      title: null,
      model: null,
      status: "completed",
      childSessionId: "019f44b0-1b73-7f32-bb1b-1ff696f536e3",
      result: null,
      suppressNormalTool: true,
    });
    expect(extractXAiBackgroundTaskCompletion(metaOnlyToolCall)).toEqual([
      {
        taskId: "019f44b0-1b73-7f32-bb1b-1ff696f536e3",
        status: "completed",
        appendOutput: "",
      },
    ]);
  });

  it("keeps monitor start ACKs running and extracts task ids", () => {
    const toolCall = {
      toolCallId: "call-mon-1",
      title: "monitor",
      status: "completed" as const,
      data: {
        rawInput: {
          command: "echo mon_line_1",
          description: "Demo monitor",
        },
        rawOutput: {
          type: "Text",
          text: "Monitor started (task 019f44a5-87d1-7640-8e35-6a4667ffc873, timeout 36000000ms).\nYou will be notified on each event.",
        },
      },
    };
    expect(normalizeXAiAcpToolCallState(toolCall).status).toBe("inProgress");
    expect(extractXAiMonitorTaskId(toolCall)).toBe("019f44a5-87d1-7640-8e35-6a4667ffc873");
  });

  it("tracks text Monitor ACKs with generic titles and description-only input", () => {
    const toolCall = {
      toolCallId: "call-mon-generic-text",
      title: "Tool",
      status: "completed" as const,
      data: {
        rawInput: {
          command: "echo mon_line_1",
          description: "Demo monitor without variant",
        },
        rawOutput: {
          type: "Text",
          text: "Monitor started (task 019f44a5-87d1-7640-8e35-6a4667ffc873, timeout 36000000ms).\nYou will be notified on each event.",
        },
      },
    };

    const normalized = normalizeXAiAcpToolCallState(toolCall);
    expect(isXAiMonitorTool(normalized)).toBe(true);
    expect(normalized.status).toBe("inProgress");
    expect(extractXAiMonitorTaskId(normalized)).toBe("019f44a5-87d1-7640-8e35-6a4667ffc873");
  });

  it("keeps Grok's tool name distinct from the per-call label", () => {
    const tool = normalizeXAiAcpToolCallState({
      toolCallId: "list",
      title: "List directory /scratch",
      data: { meta: { "x.ai/tool": { name: "list_dir" } }, rawInput: { variant: "ListDir" } },
    });
    expect(tool.title).toBe("List directory /scratch");
    expect(tool.data.name).toBe("list_dir");
  });

  // Recorded from Grok 1.0.77 calling stdio MCP tools through `use_tool`.
  it("rewrites use_tool MCP calls and results into the generic ACP MCP shapes", () => {
    const meta = { "x.ai/tool": { version: 1, name: "use_tool", kind: "use_tool" } };
    const grokCall = (
      toolCallId: string,
      tool: string,
      toolInput: Record<string, unknown>,
      completion: Record<string, unknown>,
    ) => {
      const rawInput = { tool_name: tool, tool_input: toolInput };
      const updates = [
        { sessionUpdate: "tool_call", toolCallId, title: "use_tool", rawInput, _meta: meta },
        {
          sessionUpdate: "tool_call_update",
          toolCallId,
          kind: "other",
          title: tool,
          rawInput: { variant: "UseTool", ...rawInput },
          _meta: meta,
        },
        { sessionUpdate: "tool_call_update", toolCallId, ...completion },
      ];
      let state: AcpToolCallState | undefined;
      for (const update of updates) {
        state = normalizeXAiAcpToolCallState(
          mergeToolCallState(state, parseRecordedToolCallUpdate(update)),
        );
      }
      return state!;
    };
    const page = { attachmentId: "abc-html", title: "T", height: 300 };

    const rendered = grokCall(
      "call-85597c6c-6fb8-4c9c-a6a8-12c4a74ebc96-1",
      "t3-code__html_render",
      { path: "a.html" },
      {
        status: "completed",
        rawOutput: {
          type: "MCP",
          tool_name: "html_render",
          server_name: "t3-code",
          output: { OkayOutput: JSON.stringify({ htmlRender: page, message: "Shown" }) },
        },
      },
    );
    expect(extractMcpToolCallIdentity(rendered)).toEqual({
      server: "t3-code",
      tool: "html_render",
    });
    expect(rendered.data.rawInput).toMatchObject({ arguments: { path: "a.html" } });
    expect(
      htmlRenderFromToolItem({ toolName: "t3-code.html_render", output: rendered.data.rawOutput }),
    ).toEqual(page);

    const failed = grokCall(
      "call-2baebdc5-2446-4ac2-9652-85f97a76a05b-2",
      "pencil__browser",
      { action: "load-page" },
      {
        status: "failed",
        rawOutput: {
          type: "MCP",
          tool_name: "browser",
          server_name: "pencil",
          output: { Error: "Page not found" },
          is_error: true,
        },
      },
    );
    expect(extractMcpToolCallIdentity(failed)).toEqual({ server: "pencil", tool: "browser" });
    expect(compactDynamicToolOutput(failed.data.rawOutput)?.isError).toBe(true);
  });

  it("keeps Monitor ticks running while Grok reports them in progress", () => {
    // Recorded from Grok 1.0.41: every tick is an in_progress update whose
    // Bash-shaped rawOutput already carries exit_code 0. The monitor ends only
    // through `_x.ai/task_completed`, never through a completed status.
    const command = "for i in 1 2 3; do sleep 8; echo tick $i; done";
    const started = parseRecordedToolCallUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "call-6b025a4e-621c-4526-a579-ba86ada2669c-0",
      kind: "other",
      title: "Start monitor: Watch three ticks eight seconds apart",
      locations: [],
      rawInput: {
        variant: "Monitor",
        command,
        description: "Watch three ticks eight seconds apart",
        timeout_ms: 36000000,
        persistent: false,
      },
    });
    const tick = parseRecordedToolCallUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "call-6b025a4e-621c-4526-a579-ba86ada2669c-0",
      status: "in_progress",
      content: [{ type: "content", content: { type: "text", text: "tick 1\n" } }],
      rawOutput: {
        type: "Bash",
        output: [116, 105, 99, 107, 32, 49, 10],
        output_for_prompt: "tick 1\n",
        exit_code: 0,
        command,
        truncated: false,
        signal: null,
        timed_out: false,
        description: null,
        current_dir: "<workspace>",
        output_file: "",
        total_bytes: 7,
      },
    });
    const toolCall = normalizeXAiAcpToolCallState(mergeToolCallState(started, tick));
    expect(isXAiMonitorTool(toolCall)).toBe(true);
    expect(toolCall.status).toBe("inProgress");
  });

  it("finishes monitors from the recorded task_completed snapshot", () => {
    // Fields from the grok_monitor recording (Grok 1.0.41).
    const completed = {
      sessionId: "01a0d660-c1bb-7842-91a3-02d91dc8b0d2",
      update: {
        sessionUpdate: "task_completed",
        task_snapshot: {
          task_id: "01a0d660-f98d-7ef3-a291-97af1c2b6455",
          command: "for i in 1 2 3; do sleep 8; echo tick $i; done",
          display_command: "[monitor] Watch three tick echoes",
          output: "tick 1\ntick 2\ntick 3\n",
          exit_code: 0,
          kind: "monitor",
          description: "Watch three tick echoes",
        },
      },
    };
    expect(xAiBackgroundTaskLifecycleMutation(completed, "completed")).toEqual({
      sessionId: "01a0d660-c1bb-7842-91a3-02d91dc8b0d2",
      taskId: "01a0d660-f98d-7ef3-a291-97af1c2b6455",
      status: "completed",
      output: "tick 1\ntick 2\ntick 3\n",
      report: { kind: "monitor", label: "Watch three tick echoes" },
    });
    expect(
      xAiBackgroundTaskLifecycleMutation(
        {
          ...completed,
          update: { ...completed.update, task_snapshot: { task_id: "t", exit_code: 2 } },
        },
        "completed",
      )?.status,
    ).toBe("failed");
  });

  it("detects Monitor start ACKs from structured rawOutput when title is generic", () => {
    const toolCall = {
      toolCallId: "call-mon-generic-title",
      title: "Tool",
      status: "completed" as const,
      data: {
        rawInput: {
          command: "echo mon_line",
          description: "Demo monitor without variant",
        },
        rawOutput: {
          type: "Monitor",
          taskId: "019f44a5-87d1-7640-8e35-6a4667ffc873",
          timeoutMs: 36000000,
          persistent: false,
        },
      },
    };
    expect(isXAiMonitorTool(toolCall)).toBe(true);
    expect(normalizeXAiAcpToolCallState(toolCall).status).toBe("inProgress");
    expect(extractXAiMonitorTaskId(toolCall)).toBe("019f44a5-87d1-7640-8e35-6a4667ffc873");
  });

  it("completes status-less Bash results despite generic titles", () => {
    // A Bash result that carries no status (empty rawInput, generic title) is
    // terminalized from its exit_code. An explicit in_progress status wins:
    // that is how Grok streams a still-running monitor.
    const toolCall = {
      toolCallId: "call-wake-1",
      title: "Tool",
      data: {
        rawInput: {},
        rawOutput: {
          type: "Bash",
          output: Array.from(new TextEncoder().encode("STREAM_1\nSTREAM_DONE\n")),
          output_for_prompt: "STREAM_1\nSTREAM_DONE\n",
          exit_code: 0,
          command: "for i in 1 2; do echo STREAM_$i; done; echo STREAM_DONE",
        },
      },
    };
    expect(isXAiMonitorTool(toolCall)).toBe(false);
    const normalized = normalizeXAiAcpToolCallState(toolCall);
    expect(normalized.status).toBe("completed");
    expect(normalized.title).toBe("for i in 1 2; do echo STREAM_$i; done; echo STREAM_DONE");
    expect(
      normalizeXAiAcpToolCallState({
        ...toolCall,
        data: {
          ...toolCall.data,
          rawOutput: { ...toolCall.data.rawOutput, exit_code: 2 },
        },
      }).status,
    ).toBe("failed");
  });

  it("keeps empty successful Bash updates running until native output or turn settlement", () => {
    const normalized = normalizeXAiAcpToolCallState({
      toolCallId: "call-bash-permission-ack",
      title: "Ran command",
      status: "completed",
      data: {
        rawInput: { command: "sleep 40" },
        rawOutput: { type: "Bash", exit_code: 0 },
      },
    });
    expect(normalized.status).toBe("inProgress");
  });

  it("ends a command that printed nothing when Grok reports it completed", () => {
    // The last frame of `mkdir x` from Grok 2.0.25.
    const normalized = normalizeXAiAcpToolCallState({
      toolCallId: "call-silent",
      title: "Execute `mkdir x`",
      status: "completed",
      data: {
        rawInput: { command: "mkdir x", description: "Make a folder" },
        content: [{ type: "content", content: { type: "text", text: "" } }],
        rawOutput: {
          type: "Bash",
          output: [],
          output_for_prompt: "",
          exit_code: 0,
          command: "mkdir x",
          description: "Make a folder",
          total_bytes: 0,
        },
      },
    });
    expect(normalized.status).toBe("completed");
  });

  it("keeps structured Monitor start ACKs running and extracts taskId", () => {
    const toolCall = {
      toolCallId: "call-mon-3",
      title: "Start monitor: Wait 30s then list directory",
      status: "completed" as const,
      data: {
        rawInput: {
          variant: "Monitor",
          command: "sleep 30 && ls",
          description: "Wait 30s then list directory",
        },
        rawOutput: {
          type: "Monitor",
          taskId: "019f44b8-8e98-7c80-a40e-df1e26a5f9e3",
          timeoutMs: 36000000,
          persistent: false,
        },
      },
    };
    expect(normalizeXAiAcpToolCallState(toolCall).status).toBe("inProgress");
    expect(extractXAiMonitorTaskId(toolCall)).toBe("019f44b8-8e98-7c80-a40e-df1e26a5f9e3");
  });

  it("replaces generic ACP titles with description / Monitor labels", () => {
    expect(isGenericAcpToolTitle("Tool")).toBe(true);
    expect(isGenericAcpToolTitle("Read package.json")).toBe(false);
    expect(
      resolveXAiAcpToolTitle({
        toolCallId: "call-mon-title",
        title: "Tool",
        status: "completed",
        data: {
          rawInput: {
            variant: "Monitor",
            command: "sleep 30 && ls",
            description: "Wait 30s then list directory",
          },
        },
      }),
    ).toBe("Monitor: Wait 30s then list directory");
    const normalized = normalizeXAiAcpToolCallState({
      toolCallId: "call-mon-title",
      title: "Tool",
      status: "completed",
      data: {
        rawInput: {
          variant: "Monitor",
          command: "sleep 30 && ls",
          description: "Wait 30s then list directory",
        },
        rawOutput: {
          type: "Monitor",
          taskId: "019f44b8-8e98-7c80-a40e-df1e26a5f9e3",
          timeoutMs: 36000000,
          persistent: false,
        },
      },
    });
    expect(normalized.title).toBe("Monitor: Wait 30s then list directory");
    expect(normalized.status).toBe("inProgress");
    // Non-generic titles from the CLI are preserved.
    expect(
      resolveXAiAcpToolTitle({
        toolCallId: "call-read",
        title: "Read package.json",
        status: "inProgress",
        data: { rawInput: { path: "package.json" } },
      }),
    ).toBe("Read package.json");
  });

  it("hydrates monitor completion from TaskOutput get_command envelopes", () => {
    expect(
      extractXAiBackgroundTaskCompletion({
        toolCallId: "call-get-mon",
        title: "Wait 30s then list directory",
        status: "completed",
        data: {
          rawInput: {
            variant: "TaskOutput",
            task_ids: ["019f44b8-8e98-7c80-a40e-df1e26a5f9e3"],
          },
          rawOutput: {
            type: "TaskOutput",
            Result: {
              task_id: "019f44b8-8e98-7c80-a40e-df1e26a5f9e3",
              command: "[monitor] Wait 30s then list directory",
              status: "completed",
              exit_code: 0,
              output: "agents\nAGENTS.md\nnotes\n",
            },
          },
        },
      }),
    ).toEqual([
      {
        taskId: "019f44b8-8e98-7c80-a40e-df1e26a5f9e3",
        status: "completed",
        appendOutput: "agents\nAGENTS.md\nnotes",
      },
    ]);
  });

  it("hydrates monitor completion from a standalone TaskOutput frame without rawInput", () => {
    // Post-settle shape observed live (2026-07-12): the final
    // get_command_or_subagent_output update carries only rawOutput; the frame
    // is parsed in isolation (no in-turn merge), and this completion is the
    // ONLY end signal when the agent consumed the output itself (no "Monitor
    // ended" reminder follows).
    expect(
      extractXAiBackgroundTaskCompletion({
        toolCallId: "call-c29e64dd-ce5d-4eac-a6ca-c20513fefac3-1",
        title: "[monitor] Stream numbered markers every 3s (019f54a0)",
        status: "completed",
        data: {
          rawOutput: {
            type: "TaskOutput",
            Result: {
              task_id: "019f54a0-06a8-77f2-8214-e24937cad564",
              command: "[monitor] Stream numbered markers every 3s",
              status: "completed",
              exit_code: 0,
              output: "STREAM_1\nSTREAM_DONE\n",
            },
          },
        },
      }),
    ).toMatchObject([
      {
        taskId: "019f54a0-06a8-77f2-8214-e24937cad564",
        status: "completed",
      },
    ]);
  });

  it("hydrates every requested monitor when TaskOutput has no result task_id", () => {
    expect(
      extractXAiBackgroundTaskCompletion({
        toolCallId: "call-get-multi-mon",
        title: "get_command_or_subagent_output",
        status: "completed",
        data: {
          rawInput: {
            variant: "TaskOutput",
            task_ids: [
              "019f44a6-4820-7402-925d-bc862ee711dd",
              "019f44b0-1b73-7f32-bb1b-1ff696f536e3",
            ],
          },
          rawOutput: {
            type: "TaskOutput",
            Result: {
              status: "completed",
              exit_code: 0,
              output: "BOTH_DONE\n",
            },
          },
        },
      }),
    ).toEqual([
      {
        taskId: "019f44a6-4820-7402-925d-bc862ee711dd",
        status: "completed",
        appendOutput: "BOTH_DONE",
      },
      {
        taskId: "019f44b0-1b73-7f32-bb1b-1ff696f536e3",
        status: "completed",
        appendOutput: "BOTH_DONE",
      },
    ]);
  });

  it("keeps every requested monitor running when a completed poll has no terminal task status", () => {
    expect(
      extractXAiBackgroundTaskCompletion({
        toolCallId: "call-get-running-monitors",
        title: "get_command_or_subagent_output",
        status: "completed",
        data: {
          rawInput: {
            variant: "TaskOutput",
            task_ids: [
              "019f44a6-4820-7402-925d-bc862ee711dd",
              "019f44b0-1b73-7f32-bb1b-1ff696f536e3",
            ],
          },
          rawOutput: {
            type: "TaskOutput",
            Result: {
              output: "No task has reached a terminal state.",
            },
          },
        },
      }),
    ).toEqual([
      {
        taskId: "019f44a6-4820-7402-925d-bc862ee711dd",
        status: "running",
        appendOutput: "No task has reached a terminal state.",
      },
      {
        taskId: "019f44b0-1b73-7f32-bb1b-1ff696f536e3",
        status: "running",
        appendOutput: "No task has reached a terminal state.",
      },
    ]);
  });

  it("treats Exit Code: -1 text envelopes as failed", () => {
    expect(
      extractXAiBackgroundTaskCompletion({
        toolCallId: "call-get-neg",
        title: "get_command_or_subagent_output",
        status: "completed",
        data: {
          rawInput: {
            variant: "TaskOutput",
            task_ids: ["019f44b8-8e98-7c80-a40e-df1e26a5f9e3"],
          },
          rawOutput: {
            type: "Text",
            text: ["=== Task 019f44b8-8e98-7c80-a40e-df1e26a5f9e3 ===", "Exit Code: -1"].join("\n"),
          },
        },
      }),
    ).toMatchObject([
      {
        taskId: "019f44b8-8e98-7c80-a40e-df1e26a5f9e3",
        status: "failed",
      },
    ]);
  });

  it("learns nothing about a task from a poll that was refused", () => {
    const child = "019f44b8-8e98-7c80-a40e-df1e26a5f9e3";
    const poll = (rawOutput?: unknown) => ({
      toolCallId: "call-poll",
      title: "get_command_or_subagent_output",
      status: "failed" as const,
      data: {
        rawInput: { variant: "TaskOutput", task_ids: [child] },
        ...(rawOutput === undefined ? {} : { rawOutput }),
        content: [{ type: "content", content: { type: "text", text: "invalid arguments" } }],
      },
    });
    const broken = poll({ error: "tool_execution_failed", message: "invalid arguments" });
    for (const refused of [poll(), broken]) {
      expect(extractXAiBackgroundTaskCompletion(refused)).toEqual([]);
      expect(extractXAiAcpSubagentUpdate(refused)).toBeUndefined();
    }
    // Grok no longer has this task: nothing will ever report on it.
    const gone = poll({ type: "TaskOutput", TaskNotFound: `Task ${child} not found.` });
    expect(extractXAiBackgroundTaskCompletion(gone)).toMatchObject([
      { taskId: child, status: "failed" },
    ]);
    expect(extractXAiAcpSubagentUpdate(gone)).toMatchObject({
      childSessionId: child,
      status: "failed",
    });
  });

  it("tombstones confirmed kills and ignores failed kill calls", () => {
    expect(
      extractXAiKilledBackgroundTasks({
        toolCallId: "call-kill-1",
        title: "kill_command_or_subagent",
        status: "completed",
        data: {
          rawInput: {
            variant: "Kill",
            task_ids: ["call-bg-1", "call-bg-2", "call-bg-1"],
          },
        },
      }),
    ).toEqual([
      { taskId: "call-bg-1", status: "completed", appendOutput: "" },
      { taskId: "call-bg-2", status: "completed", appendOutput: "" },
    ]);
    // Singular task_id shape, matched by variant when the title is generic.
    expect(
      extractXAiKilledBackgroundTasks({
        toolCallId: "call-kill-2",
        title: "Tool",
        status: "failed",
        data: { rawInput: { variant: "kill", task_id: "call-bg-3" } },
      }),
    ).toEqual([]);
    // In-flight kill calls and unrelated tools contribute nothing.
    expect(
      extractXAiKilledBackgroundTasks({
        toolCallId: "call-kill-3",
        title: "kill_command_or_subagent",
        status: "inProgress",
        data: { rawInput: { task_ids: ["call-bg-4"] } },
      }),
    ).toEqual([]);
    expect(
      extractXAiKilledBackgroundTasks({
        toolCallId: "call-get",
        title: "get_command_or_subagent_output",
        status: "completed",
        data: { rawInput: { variant: "TaskOutput", task_ids: ["call-bg-5"] } },
      }),
    ).toEqual([]);
  });

  // Grok 1.0.62 frames from a leak-hunt run that hung for 85 minutes: commands
  // moved to the background after their 30 s block keep the tool call id as
  // the task id, and their poll and kill results never matched the row.
  const autoBackgroundedTaskId = "call-e975ffca-83c6-4040-84a3-e7e56870a4b9-37";

  it("hydrates a polled task whose id is the tool call id", () => {
    expect(
      extractXAiBackgroundTaskCompletion({
        toolCallId: "call-6344fbd2-5a4f-4c5e-92e5-c1b6f5904b8c-40",
        title: 'export PATH="/usr/bin:/bin"',
        status: "completed",
        data: {
          rawInput: {
            variant: "TaskOutput",
            task_ids: [autoBackgroundedTaskId],
            timeout_ms: 0,
          },
          rawOutput: {
            type: "TaskOutput",
            Result: {
              task_id: autoBackgroundedTaskId,
              command: 'export PATH="/usr/bin:/bin"',
              status: "completed",
              exit_code: 0,
              output: "wrote strings\n",
            },
          },
        },
      }),
    ).toMatchObject([{ taskId: autoBackgroundedTaskId, status: "completed" }]);
    // Request ids alone (no structured result yet) still name the task.
    expect(
      extractXAiBackgroundTaskCompletion({
        toolCallId: "call-poll-2",
        title: "get_command_or_subagent_output",
        status: "inProgress",
        data: { rawInput: { variant: "TaskOutput", task_ids: [autoBackgroundedTaskId] } },
      }),
    ).toMatchObject([{ taskId: autoBackgroundedTaskId, status: "running" }]);
  });

  it("keeps subagent hydration on UUID ids", () => {
    // A shell poll must not open a phantom subagent row.
    expect(
      extractXAiAcpSubagentUpdate({
        toolCallId: "call-poll-3",
        title: "get_command_or_subagent_output",
        status: "completed",
        data: {
          rawInput: { variant: "TaskOutput", task_ids: [autoBackgroundedTaskId] },
          rawOutput: {
            type: "TaskOutput",
            Result: { task_id: autoBackgroundedTaskId, status: "completed", exit_code: 0 },
          },
        },
      })?.childSessionId ?? null,
    ).toBeNull();
  });

  it("keeps the normal tool frame for a command result from a mixed-ID poll", () => {
    const toolCall: AcpToolCallState = {
      toolCallId: "call-mixed-poll",
      title: "get_command_or_subagent_output",
      status: "completed",
      data: {
        rawInput: {
          variant: "TaskOutput",
          task_ids: [
            "019f44a6-4820-7402-925d-bc862ee711dd",
            "call-7c835a60-7bf5-4284-a5c7-cf42a4212ece-29",
          ],
        },
        rawOutput: {
          type: "TaskOutput",
          Result: {
            task_id: "call-7c835a60-7bf5-4284-a5c7-cf42a4212ece-29",
            status: "completed",
            exit_code: 0,
            output: "done",
          },
        },
      },
    };
    expect(extractXAiAcpSubagentUpdate(toolCall)).toBeUndefined();
    expect(extractXAiBackgroundTaskCompletion(toolCall)).toEqual([
      {
        taskId: "call-7c835a60-7bf5-4284-a5c7-cf42a4212ece-29",
        status: "completed",
        appendOutput: "done",
      },
    ]);
  });

  // Grok answers one call about several tasks with one entry per task and no text
  // (grok-build `MultiTaskOutputResult`).
  const pollOfSeveral = (results: ReadonlyArray<Record<string, unknown>>): AcpToolCallState => ({
    toolCallId: "call-poll-several",
    title: "multi-wait (wait_all)",
    status: "completed",
    data: {
      rawInput: { variant: "TaskOutput", task_ids: results.map((result) => result.task_id) },
      rawOutput: {
        type: "TaskOutput",
        MultiResult: { mode: "wait_all", results, summary: "tasks completed (wait_all)" },
      },
    },
  });

  it("gives each task of one poll its own status and output", () => {
    const [done, failed, running, gone] = [1, 2, 3, 4].map(
      (n) => `019f44a6-4820-7402-925d-bc862ee711d${n}`,
    );
    expect(
      extractXAiBackgroundTaskCompletion(
        pollOfSeveral([
          { task_id: done, status: "completed", exit_code: 0, output: "built\n" },
          { task_id: failed, status: "failed", exit_code: 2, output: "broken\n" },
          { task_id: running, status: "running", exit_code: null, output: "" },
          {
            task_id: gone,
            status: "not_found",
            exit_code: null,
            output: `Task ${gone} not found.`,
          },
        ]),
      ),
    ).toEqual([
      { taskId: done, status: "completed", appendOutput: "built" },
      { taskId: failed, status: "failed", appendOutput: "broken" },
      { taskId: running, status: "running", appendOutput: "" },
    ]);
  });

  it("ends the subagent that a poll of several reports as finished", () => {
    const working = "019f44a6-4820-7402-925d-bc862ee711d1";
    const finished = "019f44a6-4820-7402-925d-bc862ee711d2";
    expect(
      extractXAiAcpSubagentUpdate(
        pollOfSeveral([
          { task_id: working, status: "running", output: "Subagent is still running." },
          { task_id: finished, status: "completed", exit_code: 0, output: "All good." },
        ]),
      ),
    ).toMatchObject({ childSessionId: finished, status: "completed", result: "All good." });
  });

  it("knows Grok's words for a stopped and a timed out task", () => {
    const taskId = "019f44a6-4820-7402-925d-bc862ee711dd";
    const poll = (result: Record<string, unknown>): AcpToolCallState => ({
      toolCallId: "call-poll-one",
      title: "[subagent:explore] Look around (019f44a6)",
      status: "completed",
      data: {
        rawInput: { variant: "TaskOutput", task_ids: [taskId] },
        rawOutput: { type: "TaskOutput", Result: { task_id: taskId, exit_code: null, ...result } },
      },
    });
    const stopped = poll({ status: "cancelled", output: "Subagent was cancelled" });
    expect(extractXAiAcpSubagentUpdate(stopped)?.status).toBe("cancelled");
    // A command the agent stopped itself is no failure, as when it kills one.
    expect(extractXAiBackgroundTaskCompletion(stopped)[0]?.status).toBe("completed");
    const late = poll({ status: "timed_out", output: "partial" });
    expect(extractXAiBackgroundTaskCompletion(late)[0]?.status).toBe("failed");
    // A message sent meanwhile ends only the wait. Grok words that as a cancelled task.
    const interrupted = poll({
      status: "cancelled",
      output:
        "Wait interrupted: the user sent a message.\n\nIf you choose to wait on these tasks again, resume with the called task_ids only.",
    });
    expect(extractXAiAcpSubagentUpdate(interrupted)).toMatchObject({
      status: "running",
      result: null,
    });
    expect(extractXAiBackgroundTaskCompletion(interrupted)).toEqual([
      { taskId, status: "running", appendOutput: "" },
    ]);
  });

  it("tombstones Grok 1.0.62 KillTask results", () => {
    const killed = "call-3644bf87-3339-4141-b5b9-719847725432-22";
    const kill = (outcome: string) =>
      extractXAiKilledBackgroundTasks({
        toolCallId: "call-e975ffca-83c6-4040-84a3-e7e56870a4b9-36",
        // The finished call is retitled from kill_command_or_subagent.
        title: "kill call-364 (killed)",
        status: "completed",
        data: {
          rawInput: { variant: "KillTask", task_id: killed },
          rawOutput: {
            type: "KillTask",
            Result: { task_id: killed, outcome, message: "Task was terminated successfully" },
          },
        },
      });
    expect(kill("killed")).toEqual([{ taskId: killed, status: "completed", appendOutput: "" }]);
    expect(kill("already_exited")).toEqual([
      { taskId: killed, status: "completed", appendOutput: "" },
    ]);
    expect(
      extractXAiKilledBackgroundTasks({
        toolCallId: "call-failed-kill",
        title: "kill",
        status: "completed",
        data: {
          rawInput: { variant: "KillTask", task_id: killed },
          rawOutput: { type: "KillTask", outcome: "failed" },
        },
      }),
    ).toEqual([]);
    expect(kill("not_found")).toEqual([]);
    // A batch kill ends only the tasks it reports killed.
    expect(
      extractXAiKilledBackgroundTasks({
        toolCallId: "call-kill-batch",
        title: "kill 2 tasks",
        status: "completed",
        data: {
          rawInput: { variant: "KillTask", task_ids: [killed, autoBackgroundedTaskId] },
          rawOutput: {
            type: "KillTask",
            MultiResult: {
              results: [
                { task_id: killed, outcome: "killed" },
                { task_id: autoBackgroundedTaskId, outcome: "error" },
              ],
            },
          },
        },
      }),
    ).toEqual([{ taskId: killed, status: "completed", appendOutput: "" }]);
  });

  it("maps task lifecycle notifications to background mutations", () => {
    // task_backgrounded carries the cancelled call's tool_call_id as task_id.
    expect(
      xAiBackgroundTaskLifecycleMutation(
        {
          sessionId: "session-1",
          update: {
            sessionUpdate: "task_backgrounded",
            tool_call_id: "call-bg-1",
            task_id: "call-bg-1",
          },
        },
        "running",
      ),
    ).toEqual({ sessionId: "session-1", taskId: "call-bg-1", status: "running" });
    // task_completed nests the id inside task_snapshot.
    expect(
      xAiBackgroundTaskLifecycleMutation(
        {
          sessionId: "session-1",
          update: {
            sessionUpdate: "task_completed",
            task_snapshot: { task_id: "call-bg-1" },
          },
        },
        "completed",
      ),
    ).toEqual({ sessionId: "session-1", taskId: "call-bg-1", status: "completed" });
    expect(
      xAiBackgroundTaskLifecycleMutation(
        { sessionId: "session-1", update: { sessionUpdate: "task_completed" } },
        "completed",
      ),
    ).toBeNull();
  });

  it("fails a background task that Grok cut off, which has a signal and no exit code", () => {
    const ended = (task_snapshot: object) =>
      xAiBackgroundTaskLifecycleMutation(
        {
          sessionId: "session-1",
          update: {
            sessionUpdate: "task_completed",
            task_snapshot: { task_id: "call-bg-1", exit_code: null, ...task_snapshot },
          },
        },
        "completed",
      )?.status;
    // grok-build `terminal.rs`: 10 hours, 5 GB of output, or a crash.
    for (const signal of ["max_runtime", "output_limit", "signal 11"]) {
      expect(ended({ signal, explicitly_killed: false })).toBe("failed");
    }
    // Stopped on purpose, or left over from a program that ended before.
    expect(ended({ signal: "signal 15", explicitly_killed: true })).toBe("completed");
    expect(ended({ signal: "session_restart", explicitly_killed: false })).toBe("completed");
    expect(ended({ signal: null, explicitly_killed: false })).toBe("completed");
  });

  it.effect("tracks canonical Grok task lifecycle notifications", () =>
    Effect.gen(function* () {
      const handlers = new Map<string, (notification: unknown) => Effect.Effect<void>>();
      const mutations: Array<{
        readonly sessionId: string;
        readonly taskId: string;
        readonly status: "running" | "completed" | "failed";
      }> = [];
      const runtime = {
        handleExtNotification: (
          method: string,
          _schema: unknown,
          handler: (notification: unknown) => Effect.Effect<void>,
        ) => {
          handlers.set(method, handler);
          return Effect.void;
        },
      } as unknown as Pick<AcpSessionRuntime.AcpSessionRuntime["Service"], "handleExtNotification">;

      yield* registerXAiBackgroundTaskTracking(runtime, (mutation) =>
        Effect.sync(() => mutations.push(mutation)),
      );

      const backgrounded = handlers.get("x.ai/task_backgrounded");
      const completed = handlers.get("x.ai/task_completed");
      expect(backgrounded).toBeDefined();
      expect(completed).toBeDefined();
      yield* backgrounded!({
        sessionId: "session-1",
        update: {
          sessionUpdate: "task_backgrounded",
          tool_call_id: "call-bg-1",
          task_id: "task-bg-1",
        },
      });
      yield* completed!({
        sessionId: "session-1",
        update: {
          sessionUpdate: "task_completed",
          task_snapshot: { task_id: "task-bg-1" },
        },
      });
      expect(mutations).toEqual([
        { sessionId: "session-1", taskId: "task-bg-1", status: "running" },
        { sessionId: "session-1", taskId: "task-bg-1", status: "completed" },
      ]);
      expect(handlers.has("_x.ai/task_backgrounded")).toBe(true);
      expect(handlers.has("_x.ai/task_completed")).toBe(true);
    }),
  );

  it("detects persistent Monitor start ACKs", () => {
    expect(
      isXAiPersistentMonitor({
        toolCallId: "call-mon-persist",
        title: "Monitor",
        status: "completed",
        data: {
          rawInput: { variant: "Monitor" },
          rawOutput: {
            type: "Monitor",
            taskId: "019f44b8-8e98-7c80-a40e-df1e26a5f9e3",
            timeoutMs: 36000000,
            persistent: true,
          },
        },
      }),
    ).toBe(true);
    expect(
      isXAiPersistentMonitor({
        toolCallId: "call-mon-ephemeral",
        title: "Monitor",
        status: "completed",
        data: {
          rawInput: { variant: "Monitor" },
          rawOutput: {
            type: "Monitor",
            taskId: "019f44b8-8e98-7c80-a40e-df1e26a5f9e3",
            timeoutMs: 36000000,
            persistent: false,
          },
        },
      }),
    ).toBe(false);
  });

  it("keeps a standalone TaskOutput completion terminal through normalize", () => {
    // Must remain offer evidence post-settle: normalize must not demote it to
    // inProgress the way monitor start ACKs are.
    expect(
      normalizeXAiAcpToolCallState({
        toolCallId: "call-c29e64dd-ce5d-4eac-a6ca-c20513fefac3-1",
        title: "[monitor] Stream numbered markers every 3s (019f54a0)",
        status: "completed",
        data: {
          rawOutput: {
            type: "TaskOutput",
            Result: {
              task_id: "019f54a0-06a8-77f2-8214-e24937cad564",
              status: "completed",
              exit_code: 0,
              output: "STREAM_DONE\n",
            },
          },
        },
      }).status,
    ).toBe("completed");
  });

  it("parses monitor event lines and end reminders", () => {
    expect(
      extractXAiAcpBackgroundToolMutation(
        '<monitor-event task_id="019f44a5-87d1-7640-8e35-6a4667ffc873">\n[Demo] mon_line_1\n</monitor-event>',
      ),
    ).toEqual([
      {
        taskId: "019f44a5-87d1-7640-8e35-6a4667ffc873",
        status: "running",
        appendOutput: "[Demo] mon_line_1\n",
      },
    ]);
    expect(
      extractXAiAcpBackgroundToolMutation(
        [
          "<system-reminder>",
          'Monitor "019f44a5-87d1-7640-8e35-6a4667ffc873" ended: [monitor ended: exited (code 0)].',
          "Description: Demo monitor",
          "</system-reminder>",
        ].join("\n"),
      ),
    ).toMatchObject([
      {
        taskId: "019f44a5-87d1-7640-8e35-6a4667ffc873",
        status: "completed",
      },
    ]);
    // Description/output may contain "error" without meaning the monitor failed.
    expect(
      extractXAiAcpBackgroundToolMutation(
        [
          "<system-reminder>",
          'Monitor "019f44a5-87d1-7640-8e35-6a4667ffc873" ended: [monitor ended: exited (code 0)].',
          "Description: watch error logs for failed deploys",
          "error: nothing found",
          "</system-reminder>",
        ].join("\n"),
      ),
    ).toMatchObject([
      {
        taskId: "019f44a5-87d1-7640-8e35-6a4667ffc873",
        status: "completed",
      },
    ]);
  });

  it("parses every monitor-event and trailing end notice in one chunk", () => {
    const mutations = extractXAiAcpBackgroundToolMutation(
      [
        '<monitor-event task_id="019f44a5-87d1-7640-8e35-6a4667ffc873">',
        "[Demo] mon_line_1",
        "</monitor-event>",
        '<monitor-event task_id="019f44a5-87d1-7640-8e35-6a4667ffc873">',
        "[Demo] mon_line_2",
        "</monitor-event>",
        'Monitor "019f44a5-87d1-7640-8e35-6a4667ffc873" ended: [monitor ended: exited (code 0)].',
      ].join("\n"),
    );
    expect(mutations).toHaveLength(3);
    expect(mutations[0]).toEqual({
      taskId: "019f44a5-87d1-7640-8e35-6a4667ffc873",
      status: "running",
      appendOutput: "[Demo] mon_line_1\n",
    });
    expect(mutations[1]).toEqual({
      taskId: "019f44a5-87d1-7640-8e35-6a4667ffc873",
      status: "running",
      appendOutput: "[Demo] mon_line_2\n",
    });
    expect(mutations[2]).toMatchObject({
      taskId: "019f44a5-87d1-7640-8e35-6a4667ffc873",
      status: "completed",
    });
  });

  it("parses batched monitor event blocks as running mutations", () => {
    expect(
      extractXAiAcpBackgroundToolMutation(
        [
          "3 monitor events from 1 monitor (use get_command_or_subagent_output to identify each monitor):",
          "",
          '<monitor description="Stream STREAM_i every 3s" task_id="019f545d-4d39-7001-b1c8-c7744c448ec1">',
          "[1] STREAM_7",
          "[2] STREAM_8",
          "[3] STREAM_9",
          "</monitor>",
        ].join("\n"),
      ),
    ).toEqual([
      {
        taskId: "019f545d-4d39-7001-b1c8-c7744c448ec1",
        status: "running",
        appendOutput: "[1] STREAM_7\n[2] STREAM_8\n[3] STREAM_9\n",
      },
    ]);
  });

  it("parses the subagent completed reminder as an end notice", () => {
    expect(
      extractXAiAcpSubagentEndNotice(
        [
          "<system-reminder>",
          'Background subagent "019f5470-bf92-7a90-afb3-5a6cea5b34a3" (general-purpose: "Run sleep then echo token") completed successfully.',
          "Duration: 28.8s | Tool calls: 1 | Turns: 1",
          'Use get_task_output("019f5470-bf92-7a90-afb3-5a6cea5b34a3") to see the full output.',
          "</system-reminder>",
        ].join("\n"),
      ),
    ).toEqual({
      childSessionId: "019f5470-bf92-7a90-afb3-5a6cea5b34a3",
      status: "completed",
    });
  });

  it("parses a failed subagent reminder as a failed end notice", () => {
    expect(
      extractXAiAcpSubagentEndNotice(
        'Background subagent "019f5470-bf92-7a90-afb3-5a6cea5b34a3" (general-purpose: "Run sleep then echo token") failed.',
      ),
    ).toEqual({
      childSessionId: "019f5470-bf92-7a90-afb3-5a6cea5b34a3",
      status: "failed",
    });
  });

  it("reads a subagent's outcome from its own sentence, not from what it wrote", () => {
    // grok-build `outcome_words` and `format_subagent_completion`.
    const notice = (outcome: string, output: string) =>
      extractXAiAcpSubagentEndNotice(
        `<system-reminder>\nBackground subagent "019f5470-bf92-7a90-afb3-5a6cea5b34a3" (general-purpose: "Build") ${outcome}.\n${output}\n</system-reminder>`,
      )?.status;
    expect(notice("completed with failure", "The build stopped.")).toBe("failed");
    expect(notice("completed with failure", "Step 1 completed successfully.")).toBe("failed");
    expect(notice("was cancelled", "Step 1 completed successfully.")).toBe("failed");
    expect(notice("completed successfully", "0 tests failed")).toBe("completed");
  });

  it("ignores prompt text that merely mentions subagents", () => {
    expect(
      extractXAiAcpSubagentEndNotice("Live-test post-settle subagent completion."),
    ).toBeUndefined();
    expect(
      extractXAiAcpSubagentEndNotice(
        'Background subagent "019f5470-bf92-7a90-afb3-5a6cea5b34a3" (general-purpose: "Run sleep then echo token") is still running.',
      ),
    ).toBeUndefined();
  });

  it("does not treat nested parentheses in the title as the outcome verb", () => {
    expect(
      extractXAiAcpSubagentEndNotice(
        'Background subagent "019f5470-bf92-7a90-afb3-5a6cea5b34a3" (general-purpose: "Check (backend) failed tests") is still running.',
      ),
    ).toBeUndefined();
    expect(
      extractXAiAcpSubagentEndNotice(
        'Background subagent "019f5470-bf92-7a90-afb3-5a6cea5b34a3" (general-purpose: "Check (backend) failed tests") completed successfully.',
      ),
    ).toEqual({
      childSessionId: "019f5470-bf92-7a90-afb3-5a6cea5b34a3",
      status: "completed",
    });
  });

  it("extracts questions from the real xAI ask_user_question payload shape", () => {
    const questions = extractXAiAskUserQuestions({
      sessionId: "session-1",
      toolCallId: "tool-call-1",
      mode: "default",
      questions: [
        {
          id: "scope",
          question: "Which scope should Grok use?",
          options: [
            { label: "Workspace", description: "Use the current workspace" },
            { label: "Session", description: "Only use this session" },
          ],
        },
      ],
    });

    expect(questions).toEqual([
      {
        id: "scope",
        header: "Question",
        question: "Which scope should Grok use?",
        multiSelect: false,
        options: [
          { label: "Workspace", description: "Use the current workspace" },
          { label: "Session", description: "Only use this session" },
        ],
      },
    ]);
  });

  it("extracts questions from wrapped _x.ai extension payloads", () => {
    const payload = {
      method: "_x.ai/ask_user_question",
      params: {
        sessionId: "session-1",
        toolCallId: "tool-call-1",
        mode: "plan",
        questions: [
          {
            question: "Which changes should be included?",
            multiSelect: true,
            options: [{ label: "Tests" }, { label: "Docs" }],
          },
        ],
      },
    };
    const decoded = decodeXAiAskUserQuestionRequest(payload);
    const questions = extractXAiAskUserQuestions(decoded);

    expect(questions).toEqual([
      {
        id: "Which changes should be included?",
        header: "Question",
        question: "Which changes should be included?",
        multiSelect: true,
        options: [
          { label: "Tests", description: "Tests" },
          { label: "Docs", description: "Docs" },
        ],
      },
    ]);
  });

  it("treats nullable multiSelect from Grok as single-select", () => {
    const questions = extractXAiAskUserQuestions({
      sessionId: "session-1",
      toolCallId: "tool-call-1",
      mode: "default",
      questions: [
        {
          question: "Which label should Grok use?",
          multiSelect: null,
          options: [
            { label: "Alpha", description: "Use the Alpha label" },
            { label: "Beta", description: "Use the Beta label" },
            { label: "Other", description: "Use the Other label" },
          ],
        },
      ],
    });

    expect(questions).toEqual([
      {
        id: "Which label should Grok use?",
        header: "Question",
        question: "Which label should Grok use?",
        multiSelect: false,
        options: [
          { label: "Alpha", description: "Use the Alpha label" },
          { label: "Beta", description: "Use the Beta label" },
          { label: "Other", description: "Use the Other label" },
        ],
      },
    ]);
  });

  it("keeps a question with blank or padded text answerable", () => {
    const params = {
      sessionId: "session-1",
      toolCallId: "tool-call-1",
      mode: "default" as const,
      questions: [
        {
          question: "Which target? ",
          options: [
            { label: "Production ", description: "" },
            { label: "Staging", description: " " },
          ],
        },
      ],
    };
    const [question] = extractXAiAskUserQuestions(params);
    expect(question).toMatchObject({
      id: "Which target?",
      question: "Which target?",
      options: [
        { label: "Production", description: "Production" },
        { label: "Staging", description: "Staging" },
      ],
    });
    expect(makeXAiAskUserQuestionResponse(params, { "Which target?": "Production" })).toEqual({
      outcome: "accepted",
      answers: { "Which target? ": ["Production "] },
    });
  });

  it("maps UI question ids back to xAI question text in accepted responses", () => {
    const response = makeXAiAskUserQuestionResponse(
      {
        sessionId: "session-1",
        toolCallId: "tool-call-1",
        mode: "default",
        questions: [
          {
            id: "scope",
            question: "Which scope should Grok use?",
            options: [
              { label: "workspace", description: "Use the current workspace" },
              { label: "session", description: "Only use this session" },
            ],
          },
        ],
      },
      { scope: "workspace" },
    );

    expect(response).toEqual({
      outcome: "accepted",
      answers: {
        "Which scope should Grok use?": ["workspace"],
      },
    });
  });

  it("orders accepted answers by the original xAI question order", () => {
    const response = makeXAiAskUserQuestionResponse(
      {
        sessionId: "session-1",
        toolCallId: "tool-call-1",
        mode: "default",
        questions: [
          {
            id: "first",
            question: "First question?",
            options: [{ label: "A", description: "A" }],
          },
          {
            id: "second",
            question: "Second question?",
            options: [{ label: "B", description: "B" }],
          },
        ],
      },
      {
        second: "B",
        first: "A",
      },
    );

    expect(Object.keys(response.answers)).toEqual(["First question?", "Second question?"]);
    expect(response).toMatchObject({
      outcome: "accepted",
      answers: {
        "First question?": ["A"],
        "Second question?": ["B"],
      },
    });
  });

  it("encodes typed custom answers as xAI Other annotations", () => {
    const response = makeXAiAskUserQuestionResponse(
      {
        method: "x.ai/ask_user_question",
        params: {
          sessionId: "session-1",
          toolCallId: "tool-call-1",
          mode: "default",
          questions: [
            {
              question: "Which ice cream flavor?",
              options: [
                { label: "vanilla", description: "Vanilla flavor" },
                { label: "chocolate", description: "Chocolate flavor" },
              ],
            },
          ],
        },
      },
      { "Which ice cream flavor?": "pistachio" },
    );

    expect(response).toEqual({
      outcome: "accepted",
      answers: {
        "Which ice cream flavor?": ["Other"],
      },
      annotations: {
        "Which ice cream flavor?": {
          notes: "pistachio",
        },
      },
    });
  });

  it("does not echo preview annotations for multi-select answers", () => {
    const response = makeXAiAskUserQuestionResponse(
      {
        sessionId: "session-1",
        toolCallId: "tool-call-1",
        mode: "default",
        questions: [
          {
            question: "Which files should Grok touch?",
            multiSelect: true,
            options: [
              {
                label: "Tests",
                description: "Update tests",
                preview: "test preview",
              },
              {
                label: "Docs",
                description: "Update docs",
                preview: "docs preview",
              },
            ],
          },
        ],
      },
      { "Which files should Grok touch?": ["Tests", "Docs"] },
    );

    expect(response).toEqual({
      outcome: "accepted",
      answers: {
        "Which files should Grok touch?": ["Tests", "Docs"],
      },
    });
  });

  it.effect("settles a hung prompt from a root-session prompt_complete notification", () =>
    Effect.gen(function* () {
      const handlers = new Map<string, (notification: unknown) => Effect.Effect<void>>();
      const hungPrompt = yield* Deferred.make<never>();
      const baseRuntime = {
        start: () =>
          Effect.succeed({
            sessionId: "root-session",
            initializeResult: {},
            sessionSetupResult: {},
            modelConfigId: undefined,
          }),
        prompt: () => Deferred.await(hungPrompt),
        cancel: Effect.void,
        handleExtNotification: (
          method: string,
          _schema: unknown,
          handler: (notification: unknown) => Effect.Effect<void>,
        ) => {
          handlers.set(method, handler);
          return Effect.void;
        },
        handleExtRequest: () => Effect.void,
      } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];

      const runtime = yield* makeXAiPromptCompletionRuntime(baseRuntime);
      const promptFiber = yield* runtime
        .prompt({ prompt: [{ type: "text", text: "hi" }] })
        .pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      const promptCompleteHandler = handlers.get("x.ai/session/prompt_complete");
      expect(promptCompleteHandler).toBeDefined();
      yield* promptCompleteHandler!({
        sessionId: "root-session",
        stopReason: "end_turn",
      });
      const response = yield* Fiber.join(promptFiber);
      expect(response.stopReason).toBe("end_turn");
      expect(handlers.has("_x.ai/session/prompt_complete")).toBe(true);
    }),
  );

  it.effect("a retry that overtakes Grok's last text chunk leaves only the replacement reply", () =>
    Effect.gen(function* () {
      const handlers = new Map<string, (notification: unknown) => Effect.Effect<void>>();
      const received: string[] = [];
      let update: (notification: unknown) => Effect.Effect<void>;
      const runtime = yield* makeXAiPromptCompletionRuntime({
        start: () => Effect.succeed({ sessionId: "root-session" }),
        handleExtNotification: (
          method: string,
          _schema: unknown,
          handler: (notification: unknown) => Effect.Effect<void>,
        ) => Effect.sync(() => handlers.set(method, handler)),
        handleSessionUpdate: (handler: typeof update) =>
          Effect.sync(() => {
            update = handler;
          }),
        prompt: ({ _meta }: { _meta: { promptId: string } }) =>
          Effect.gen(function* () {
            const chunk = (text: string, eventId?: string, promptId = _meta.promptId) =>
              update({
                sessionId: "root-session",
                _meta: { eventId, promptId },
                update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
              });
            yield* handlers.get("_x.ai/session_notification")!({
              sessionId: "root-session",
              _meta: { eventId: "root-session-12" },
              update: { sessionUpdate: "retry_state", type: "retrying" },
            });
            yield* chunk("Partial", "root-session-9");
            yield* chunk(" draft", "root-session-11");
            yield* chunk("Unrelated", "root-session-7", "other-prompt");
            yield* chunk("Unnumbered");
            yield* chunk("Final", "root-session-13");
            return { stopReason: "end_turn" };
          }),
      } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"]);
      yield* runtime.handleSessionUpdate(({ update }) =>
        Effect.sync(() => {
          if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text")
            received.push(update.content.text);
        }),
      );
      yield* runtime.prompt({ prompt: [{ type: "text", text: "hi" }] });
      expect(received).toEqual(["Unrelated", "Unnumbered", "Final"]);
    }),
  );

  it.effect("lists Grok's own schedules in every state update and again at a prompt", () =>
    Effect.gen(function* () {
      const handlers = new Map<string, (notification: unknown) => Effect.Effect<void>>();
      const listed: unknown[] = [];
      let update: ((notification: unknown) => Effect.Effect<void>) | undefined;
      const runtime = yield* makeXAiPromptCompletionRuntime({
        start: () => Effect.succeed({ sessionId: "root-session" }),
        prompt: () => Effect.succeed({ stopReason: "end_turn" }),
        handleExtNotification: (
          method: string,
          _schema: unknown,
          handler: (notification: unknown) => Effect.Effect<void>,
        ) => Effect.sync(() => handlers.set(method, handler)),
        handleSessionUpdate: (handler: (notification: unknown) => Effect.Effect<void>) =>
          Effect.sync(() => {
            update = handler;
          }),
      } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"]);
      yield* runtime.handleSessionUpdate(({ update }) =>
        Effect.sync(() => {
          listed.push(update.sessionUpdate === "state_update" ? update.background : "other");
        }),
      );
      const change = (method: string, task_id: string) =>
        handlers.get(method)!({ sessionId: "root-session", update: { task_id } });
      const idle = Effect.suspend(() =>
        update!({
          sessionId: "root-session",
          update: { sessionUpdate: "state_update", state: "idle" },
        }),
      );
      const prompt = runtime.prompt({ prompt: [{ type: "text", text: "hi" }] });
      const schedule = [{ type: "scheduled_task", taskId: "hourly" }];

      yield* prompt;
      yield* idle;
      expect(listed.splice(0)).toEqual([undefined]);
      yield* change("_x.ai/scheduled_task_created", "hourly");
      yield* prompt;
      yield* idle;
      expect(listed.splice(0)).toEqual([schedule, schedule, schedule]);
      yield* change("_x.ai/scheduled_task_deleted", "hourly");
      yield* idle;
      expect(listed).toEqual([[], undefined]);
    }),
  );

  it.effect("fails a hung prompt from an xAI rate-limit completion (#8358)", () =>
    Effect.gen(function* () {
      const handlers = new Map<string, (notification: unknown) => Effect.Effect<void>>();
      const hungPrompt = yield* Deferred.make<never>();
      const baseRuntime = {
        start: () =>
          Effect.succeed({
            sessionId: "root-session",
            initializeResult: {},
            sessionSetupResult: {},
            modelConfigId: undefined,
          }),
        prompt: () => Deferred.await(hungPrompt),
        cancel: Effect.void,
        handleExtNotification: (
          method: string,
          _schema: unknown,
          handler: (notification: unknown) => Effect.Effect<void>,
        ) => {
          handlers.set(method, handler);
          return Effect.void;
        },
        handleExtRequest: () => Effect.void,
      } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];

      const runtime = yield* makeXAiPromptCompletionRuntime(baseRuntime);
      const promptFiber = yield* runtime
        .prompt({ prompt: [{ type: "text", text: "hi" }] })
        .pipe(Effect.forkChild);
      yield* Effect.yieldNow;

      const promptCompleteHandler = handlers.get("x.ai/session/prompt_complete");
      expect(promptCompleteHandler).toBeDefined();
      yield* promptCompleteHandler!({
        sessionId: "root-session",
        stopReason: "rate_limit",
      });
      const error = yield* Fiber.join(promptFiber).pipe(Effect.flip);
      expect(error).toMatchObject({
        _tag: "AcpRequestError",
        code: -32003,
        errorMessage: "Grok usage limit reached. Try again later.",
      });
    }),
  );

  it("maps subagent_finished to a notice only for statuses Grok defines", () => {
    // Recorded from Grok 1.0.41 (ids normalized); statuses per grok-build
    // xai-grok-tools/.../task/types.rs `status()`.
    const finished = (update: Record<string, unknown>) =>
      xAiSubagentFinishedNotice({
        sessionId: "root-session",
        update: {
          sessionUpdate: "subagent_finished",
          subagent_id: "child-session",
          child_session_id: "child-session",
          tool_calls: 2,
          turns: 1,
          duration_ms: 23734,
          ...update,
        } as never,
      });
    expect(finished({ status: "completed", output: "SUBAGENT_DONE", will_wake: true })).toEqual({
      sessionId: "root-session",
      childSessionId: "child-session",
      status: "completed",
      result: "SUBAGENT_DONE",
    });
    expect(finished({ status: "failed", error: "tool crashed" })).toMatchObject({
      status: "failed",
      result: "tool crashed",
    });
    expect(
      finished({ status: "cancelled", error: "interrupted by process restart" }),
    ).toMatchObject({ status: "cancelled", result: "interrupted by process restart" });
    // A failed subagent's error is its result; `output` only accompanies success.
    expect(finished({ status: "failed", output: "partial" })).toMatchObject({ result: null });
    expect(finished({ status: "timed_out" })).toBeNull();
    expect(finished({})).toBeNull();
    expect(finished({ status: "completed", child_session_id: undefined })).toBeNull();
  });

  it.effect("settles prompts and finishes subagents from the same session notifications", () =>
    Effect.gen(function* () {
      const handlers = new Map<string, (notification: unknown) => Effect.Effect<void>>();
      let capturedMeta: Record<string, unknown> | null | undefined;
      const hungPrompt = yield* Deferred.make<never>();
      const baseRuntime = {
        start: () =>
          Effect.succeed({
            sessionId: "root-session",
            initializeResult: {},
            sessionSetupResult: {},
            modelConfigId: undefined,
          }),
        prompt: (payload: { readonly _meta?: Record<string, unknown> | null }) => {
          capturedMeta = payload._meta ?? null;
          return Deferred.await(hungPrompt);
        },
        cancel: Effect.void,
        handleExtNotification: (
          method: string,
          _schema: unknown,
          handler: (notification: unknown) => Effect.Effect<void>,
        ) => {
          handlers.set(method, handler);
          return Effect.void;
        },
      } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];
      const runtime = yield* makeXAiPromptCompletionRuntime(baseRuntime);
      const notices: Array<unknown> = [];
      // Registered after the wrapper, as the adapter does: it must not replace
      // the wrapper's prompt completion on the shared method.
      yield* registerXAiSessionUpdates({
        runtime,
        endOwnTurn: () => Effect.void,
        endReply: () => Effect.void,
        finishSubagent: (notice) => Effect.sync(() => void notices.push(notice)),
        reportCompaction: () => Effect.void,
        reportGoal: () => Effect.void,
        reportWorkflow: () => Effect.void,
        reportNotice: () => Effect.void,
        reportProviderRetry: () => Effect.void,
      });
      const sessionNotification = handlers.get("_x.ai/session_notification")!;
      yield* sessionNotification({
        sessionId: "root-session",
        update: {
          sessionUpdate: "subagent_finished",
          child_session_id: "child-session",
          status: "completed",
          output: "SUBAGENT_DONE",
        },
      });
      expect(notices).toEqual([
        {
          sessionId: "root-session",
          childSessionId: "child-session",
          status: "completed",
          result: "SUBAGENT_DONE",
        },
      ]);

      const promptFiber = yield* runtime
        .prompt({ prompt: [{ type: "text", text: "hi" }] })
        .pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* sessionNotification({
        sessionId: "root-session",
        update: {
          sessionUpdate: "turn_completed",
          prompt_id: capturedMeta?.promptId,
          stop_reason: "end_turn",
        },
      });
      const response = yield* Fiber.join(promptFiber);
      expect(response.stopReason).toBe("end_turn");
      expect(notices).toHaveLength(1);
    }),
  );

  it("reads a workflow with its phases and agents", () => {
    // Shortened from Grok 2.0.25 running /deep-research.
    const update = {
      sessionUpdate: "workflow_updated",
      run_id: "wf_01",
      name: "deep-research",
      objective: "what is a cat",
      status: "active",
      phases: [
        { title: "Plan", state: "done" },
        { title: "Research", state: "active" },
      ],
      agents: [
        { agent_id: "a", label: "planner", phase: "Plan", state: "done", tokens_used: 40 },
        { agent_id: "b", label: "reader", phase: "Research", state: "starting", tokens_used: 0 },
      ],
      elapsed_ms: 2285,
    };
    const report = (more: object) =>
      xAiWorkflowReport({ sessionId: "session", update: { ...update, ...more } });
    expect(report({})).toEqual({
      nativeTaskId: "wf_01",
      title: "deep-research",
      prompt: "what is a cat",
      model: null,
      status: "running",
      childSessionId: null,
      result: null,
      workflow: {
        name: "deep-research",
        phases: [
          { index: 0, title: "Plan" },
          { index: 1, title: "Research" },
        ],
        agents: [
          {
            index: 0,
            agentId: "a",
            label: "planner",
            state: "completed",
            phaseIndex: 0,
            phaseTitle: "Plan",
            totalTokens: 40,
          },
          {
            index: 1,
            agentId: "b",
            label: "reader",
            state: "queued",
            phaseIndex: 1,
            phaseTitle: "Research",
          },
        ],
        durationMs: 2285,
      },
    });
    expect(report({ status: "complete", result_summary: "A cat." })).toMatchObject({
      status: "completed",
      result: "A cat.",
    });
    expect(
      report({ status: "budget_limited", pause_message: "It needs more agents." }),
    ).toMatchObject({ status: "idle", result: "It needs more agents." });
    expect(report({ status: "cancelled" })?.status).toBe("cancelled");
    expect(report({ sessionUpdate: "goal_updated" })).toBeUndefined();
  });

  it("waits for a workflow only after a command that can start one", () => {
    const starts = (text: string, usage?: { readonly inputTokens: number }) =>
      xAiReplyStartsWork(text, {
        stopReason: "end_turn",
        _meta: usage === undefined ? {} : { usage },
      });
    expect(
      ["/deep-research cats", "/workflow tidy", "/tidy src"].map((text) => starts(text)),
    ).toEqual([true, true, true]);
    expect(["/goal pause", "/session-info", "hello"].map((text) => starts(text))).toEqual([
      false,
      false,
      false,
    ]);
    // A skill runs on the model.
    expect(starts("/code-review", { inputTokens: 10 })).toBe(false);
  });

  it("reads the goal Grok works on", () => {
    // Recorded from Grok 1.0.116.
    const report = (update: object) =>
      xAiGoalReport({
        sessionId: "session",
        update: {
          sessionUpdate: "goal_updated",
          objective: "Make b.txt say done",
          status: "active",
          tokens_used: 4914,
          elapsed_ms: 2683,
          ...update,
        },
      });
    const goal = { objective: "Make b.txt say done", tokensUsed: 4914, timeUsedSeconds: 2 };
    expect(report({})).toEqual({ ...goal, status: "active" });
    for (const status of ["user_paused", "back_off_paused", "no_progress_paused", "infra_paused"])
      expect(report({ status })).toEqual({ ...goal, status: "paused" });
    expect(report({ status: "budget_limited", token_budget: 5000 })).toEqual({
      ...goal,
      status: "budget_limited",
      tokenBudget: 5000,
    });
    expect(report({ status: "cleared" })).toBeNull();
    expect(report({ status: "some_new_word" })).toBeUndefined();
    // Grok 2 announces a goal before the model has named it.
    expect(report({ objective: "" })).toBeUndefined();
    expect(report({ sessionUpdate: "turn_completed" })).toBeUndefined();
  });

  it.effect("ends the reply on response_completed, so the answer to a steer is a new message", () =>
    Effect.gen(function* () {
      let notify: ((notification: unknown) => Effect.Effect<void>) | undefined;
      const ended: Array<string> = [];
      const ownTurns: Array<string> = [];
      yield* registerXAiSessionUpdates({
        runtime: {
          handleExtNotification: (_method, _schema, handler) =>
            Effect.sync(() => {
              notify = handler as (notification: unknown) => Effect.Effect<void>;
            }),
        },
        endOwnTurn: ({ sessionId }) => Effect.sync(() => void ownTurns.push(sessionId)),
        endReply: ({ sessionId }) => Effect.sync(() => void ended.push(sessionId)),
        finishSubagent: () => Effect.void,
        reportCompaction: () => Effect.void,
        reportGoal: () => Effect.void,
        reportWorkflow: () => Effect.void,
        reportNotice: () => Effect.void,
        reportProviderRetry: () => Effect.void,
      });
      yield* notify!({ sessionId: "session", update: { sessionUpdate: "response_completed" } });
      expect(ended).toEqual(["session"]);
      // A turn Grok opened itself ends under its own id, the user's prompt under another.
      for (const prompt_id of ["t3-xai-prompt-1", "subagent-completed-1"])
        yield* notify!({
          sessionId: "session",
          update: { sessionUpdate: "turn_completed", prompt_id, stop_reason: "end_turn" },
        });
      expect(ownTurns).toEqual(["session"]);
    }),
  );

  it.effect("settles a hung prompt from _x.ai/session/update turn_completed", () =>
    Effect.gen(function* () {
      const handlers = new Map<string, (notification: unknown) => Effect.Effect<void>>();
      let capturedMeta: Record<string, unknown> | null | undefined;
      const hungPrompt = yield* Deferred.make<never>();
      const baseRuntime = {
        start: () =>
          Effect.succeed({
            sessionId: "root-session",
            initializeResult: {},
            sessionSetupResult: {},
            modelConfigId: undefined,
          }),
        prompt: (payload: { readonly _meta?: Record<string, unknown> | null }) => {
          capturedMeta = payload._meta ?? null;
          return Deferred.await(hungPrompt);
        },
        cancel: Effect.void,
        handleExtNotification: (
          method: string,
          _schema: unknown,
          handler: (notification: unknown) => Effect.Effect<void>,
        ) => {
          handlers.set(method, handler);
          return Effect.void;
        },
        handleExtRequest: () => Effect.void,
      } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];

      const runtime = yield* makeXAiPromptCompletionRuntime(baseRuntime);
      const promptFiber = yield* runtime
        .prompt({ prompt: [{ type: "text", text: "hi" }] })
        .pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      const promptId = capturedMeta?.promptId;
      expect(typeof promptId).toBe("string");
      const sessionUpdateHandler = handlers.get("_x.ai/session/update");
      expect(sessionUpdateHandler).toBeDefined();
      yield* sessionUpdateHandler!({
        sessionId: "root-session",
        update: {
          sessionUpdate: "response_completed",
          usage: { input_tokens: 15, output_tokens: 5, cache_read_input_tokens: 10 },
        },
      });
      yield* sessionUpdateHandler!({
        sessionId: "root-session",
        update: {
          sessionUpdate: "turn_completed",
          prompt_id: promptId,
          stop_reason: "end_turn",
          usage: {
            inputTokens: 80,
            outputTokens: 20,
            totalTokens: 100,
            cachedReadTokens: 60,
            reasoningTokens: 5,
          },
        },
      });
      const response = yield* Fiber.join(promptFiber);
      expect(response.stopReason).toBe("end_turn");
      expect(response._meta?.totalTokens).toBe(30);
      expect(response.usage).toEqual({
        inputTokens: 80,
        outputTokens: 20,
        totalTokens: 100,
        cachedReadTokens: 60,
        thoughtTokens: 5,
      });
    }),
  );

  it.effect("settles a hung prompt from released _x.ai/session_notification turns", () =>
    Effect.gen(function* () {
      const handlers = new Map<string, (notification: unknown) => Effect.Effect<void>>();
      const hungPrompt = yield* Deferred.make<never>();
      const baseRuntime = {
        start: () =>
          Effect.succeed({
            sessionId: "root-session",
            initializeResult: {},
            sessionSetupResult: {},
            modelConfigId: undefined,
          }),
        prompt: () => Deferred.await(hungPrompt),
        cancel: Effect.void,
        handleExtNotification: (
          method: string,
          _schema: unknown,
          handler: (notification: unknown) => Effect.Effect<void>,
        ) => {
          handlers.set(method, handler);
          return Effect.void;
        },
        handleExtRequest: () => Effect.void,
      } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];

      const runtime = yield* makeXAiPromptCompletionRuntime(baseRuntime);
      const promptFiber = yield* runtime
        .prompt({ prompt: [{ type: "text", text: "hi" }] })
        .pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      const sessionNotificationHandler = handlers.get("_x.ai/session_notification");
      expect(sessionNotificationHandler).toBeDefined();
      yield* sessionNotificationHandler!({
        sessionId: "root-session",
        update: {
          sessionUpdate: "turn_completed",
          prompt_id: "t3-xai-prompt-1",
          stop_reason: "end_turn",
        },
      });
      const response = yield* Fiber.join(promptFiber);
      expect(response.stopReason).toBe("end_turn");
      expect(handlers.has("_x.ai/session/update")).toBe(true);
    }),
  );

  it.effect("ignores turn_completed for non-pending prompt ids and task completions", () =>
    Effect.gen(function* () {
      const handlers = new Map<string, (notification: unknown) => Effect.Effect<void>>();
      const hungPrompt = yield* Deferred.make<never>();
      const baseRuntime = {
        start: () =>
          Effect.succeed({
            sessionId: "root-session",
            initializeResult: {},
            sessionSetupResult: {},
            modelConfigId: undefined,
          }),
        prompt: () => Deferred.await(hungPrompt),
        cancel: Effect.void,
        handleExtNotification: (
          method: string,
          _schema: unknown,
          handler: (notification: unknown) => Effect.Effect<void>,
        ) => {
          handlers.set(method, handler);
          return Effect.void;
        },
        handleExtRequest: () => Effect.void,
      } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];

      const runtime = yield* makeXAiPromptCompletionRuntime(baseRuntime);
      const promptFiber = yield* runtime
        .prompt({ prompt: [{ type: "text", text: "hi" }] })
        .pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      const sessionUpdateHandler = handlers.get("_x.ai/session/update");
      expect(sessionUpdateHandler).toBeDefined();
      yield* sessionUpdateHandler!({
        sessionId: "root-session",
        update: {
          sessionUpdate: "turn_completed",
          prompt_id: "task-completed-call-abc",
          stop_reason: "end_turn",
        },
      });
      yield* sessionUpdateHandler!({
        sessionId: "root-session",
        update: {
          sessionUpdate: "turn_completed",
          prompt_id: "some-other-cli-turn",
          stop_reason: "end_turn",
        },
      });
      yield* Effect.yieldNow;
      expect(promptFiber.pollUnsafe()).toBeUndefined();
      yield* Fiber.interrupt(promptFiber);
    }),
  );

  it.effect(
    "holds a prompt while SSHCode's tools connect, for a while, and for no other server",
    () =>
      Effect.gen(function* () {
        const handlers = new Map<string, (notification: unknown) => Effect.Effect<void>>();
        const sent: string[] = [];
        const baseRuntime = {
          start: () =>
            Effect.succeed({
              sessionId: "root-session",
              initializeResult: {},
              sessionSetupResult: {},
              modelConfigId: undefined,
            }),
          prompt: (payload: { readonly prompt: ReadonlyArray<{ readonly text: string }> }) =>
            Effect.sync(() => {
              sent.push(payload.prompt[0]!.text);
              return { stopReason: "end_turn" };
            }),
          cancel: Effect.void,
          handleExtNotification: (
            method: string,
            _schema: unknown,
            handler: (notification: unknown) => Effect.Effect<void>,
          ) => {
            handlers.set(method, handler);
            return Effect.void;
          },
          handleExtRequest: () => Effect.void,
        } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];
        const runtime = yield* makeXAiPromptCompletionRuntime(baseRuntime, {
          waitForServer: "t3-code",
        });
        // The chat names servers that failed, from the same notification.
        const reported: Array<readonly [string, string | null]> = [];
        yield* registerXAiMcpServerStatus(runtime, ({ name, error }) =>
          Effect.sync(() => {
            reported.push([name, error]);
          }),
        );
        const notice = (method: string, params: object) =>
          handlers.get(method)!({ sessionId: "root-session", ...params });
        const prompt = (text: string) =>
          runtime.prompt({ prompt: [{ type: "text", text }] }).pipe(Effect.forkChild);

        // As Grok 1.0 reports a new session with three servers.
        yield* notice("_x.ai/mcp/init_progress", { total: 3, connected: 0 });
        const first = yield* prompt("first");
        yield* TestClock.adjust("5 seconds");
        expect(sent).toEqual([]);
        yield* notice("_x.ai/mcp/init_progress", { total: 3, connected: 1 });
        yield* notice("_x.ai/mcp/server_status", { name: "other", status: "unavailable" });
        yield* notice("_x.ai/mcp/server_status", { name: "t3-code", status: "ready" });
        yield* TestClock.adjust("1 second");
        // Ready, but its tools are not listed yet.
        expect(sent).toEqual([]);
        yield* notice("_x.ai/mcp/init_progress", { total: 3, connected: 2 });
        yield* Fiber.join(first);
        expect(sent).toEqual(["first"]);
        expect(reported).toEqual([
          ["other", ""],
          ["t3-code", null],
        ]);

        // Once they are there, a server that still connects holds nothing up.
        yield* Fiber.join(yield* prompt("second"));
        expect(sent).toEqual(["first", "second"]);

        // A server that never answers costs a bounded wait.
        yield* notice("_x.ai/mcp/init_progress", { total: 1, connected: 0 });
        const third = yield* prompt("third");
        yield* TestClock.adjust("29 seconds");
        expect(sent).toHaveLength(2);
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(third);
        yield* Fiber.join(yield* prompt("fourth"));
        expect(sent).toHaveLength(4);
      }),
  );

  it.effect("does not report an MCP server that was switched off or removed as failed", () =>
    Effect.gen(function* () {
      const handlers = new Map<string, (notification: unknown) => Effect.Effect<void>>();
      const reported: Array<readonly [string, string | null]> = [];
      yield* registerXAiMcpServerStatus(
        {
          handleExtNotification: (method, schema, handler) =>
            Effect.sync(() => {
              handlers.set(method, (params) =>
                Schema.decodeUnknownEffect(schema)(params).pipe(
                  Effect.flatMap(handler),
                  Effect.orDie,
                ),
              );
            }),
        },
        ({ name, error }) => Effect.sync(() => void reported.push([name, error])),
      );
      // Grok watches its config: these are grok-build's `McpServerStatusReason` words.
      for (const reason of ["config_removed", "disabled", "transport_closed"]) {
        yield* handlers.get("x.ai/mcp/server_status")!({
          sessionId: "root-session",
          name: reason,
          status: "unavailable",
          reason,
        });
      }
      expect(reported).toEqual([
        ["config_removed", null],
        ["disabled", null],
        ["transport_closed", ""],
      ]);
    }),
  );

  it.effect("ignores prompt_complete notifications for foreign session ids", () =>
    Effect.gen(function* () {
      const handlers = new Map<string, (notification: unknown) => Effect.Effect<void>>();
      const hungPrompt = yield* Deferred.make<never>();
      const baseRuntime = {
        start: () =>
          Effect.succeed({
            sessionId: "root-session",
            initializeResult: {},
            sessionSetupResult: {},
            modelConfigId: undefined,
          }),
        prompt: () => Deferred.await(hungPrompt),
        cancel: Effect.void,
        handleExtNotification: (
          method: string,
          _schema: unknown,
          handler: (notification: unknown) => Effect.Effect<void>,
        ) => {
          handlers.set(method, handler);
          return Effect.void;
        },
        handleExtRequest: () => Effect.void,
      } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];

      const runtime = yield* makeXAiPromptCompletionRuntime(baseRuntime);
      const promptFiber = yield* runtime
        .prompt({ prompt: [{ type: "text", text: "hi" }] })
        .pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      const promptCompleteHandler = handlers.get("_x.ai/session/prompt_complete");
      expect(promptCompleteHandler).toBeDefined();
      yield* promptCompleteHandler!({
        sessionId: "child-session",
      });
      yield* Effect.yieldNow;
      expect(promptFiber.pollUnsafe()).toBeUndefined();
      yield* Fiber.interrupt(promptFiber);
    }),
  );

  it.effect(
    "ignores promptId-less prompt_complete when multiple prompts are pending on the same session",
    () =>
      Effect.gen(function* () {
        const handlers = new Map<string, (notification: unknown) => Effect.Effect<void>>();
        const hungPrompt = yield* Deferred.make<never>();
        const baseRuntime = {
          start: () =>
            Effect.succeed({
              sessionId: "root-session",
              initializeResult: {},
              sessionSetupResult: {},
              modelConfigId: undefined,
            }),
          prompt: () => Deferred.await(hungPrompt),
          cancel: Effect.void,
          handleExtNotification: (
            method: string,
            _schema: unknown,
            handler: (notification: unknown) => Effect.Effect<void>,
          ) => {
            handlers.set(method, handler);
            return Effect.void;
          },
          handleExtRequest: () => Effect.void,
        } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];

        const runtime = yield* makeXAiPromptCompletionRuntime(baseRuntime);
        const firstPromptFiber = yield* runtime
          .prompt({ prompt: [{ type: "text", text: "first" }] })
          .pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        const secondPromptFiber = yield* runtime
          .prompt({ prompt: [{ type: "text", text: "second" }] })
          .pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        const promptCompleteHandler = handlers.get("_x.ai/session/prompt_complete");
        expect(promptCompleteHandler).toBeDefined();
        yield* promptCompleteHandler!({
          sessionId: "root-session",
          stopReason: "end_turn",
        });
        yield* Effect.yieldNow;
        expect(firstPromptFiber.pollUnsafe()).toBeUndefined();
        expect(secondPromptFiber.pollUnsafe()).toBeUndefined();
        yield* Fiber.interrupt(firstPromptFiber);
        yield* Fiber.interrupt(secondPromptFiber);
      }),
  );

  it.effect("injects promptId and requestId into prompt _meta", () =>
    Effect.gen(function* () {
      let capturedMeta: Record<string, unknown> | null | undefined;
      const baseRuntime = {
        start: () => Effect.succeed({ sessionId: "session-1" }),
        prompt: (payload: { readonly _meta?: Record<string, unknown> | null }) => {
          capturedMeta = payload._meta ?? null;
          return Effect.succeed({ stopReason: "end_turn" as const });
        },
        cancel: Effect.void,
        handleExtNotification: () => Effect.void,
        handleExtRequest: () => Effect.void,
      } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];

      const runtime = yield* makeXAiPromptCompletionRuntime(baseRuntime);
      yield* runtime.prompt({ prompt: [{ type: "text", text: "hi" }] });

      expect(typeof capturedMeta?.promptId).toBe("string");
      expect(capturedMeta).toMatchObject({
        promptId: capturedMeta?.promptId,
        requestId: capturedMeta?.promptId,
      });
    }),
  );

  it.effect("cancels pending completions without restarting a stalled runtime", () =>
    Effect.gen(function* () {
      const hungStart = yield* Deferred.make<never>();
      const hungPrompt = yield* Deferred.make<never>();
      let startCount = 0;
      let cancelCalled = false;
      const baseRuntime = {
        start: () => {
          startCount += 1;
          return startCount === 1
            ? Effect.succeed({
                sessionId: "root-session",
                initializeResult: {},
                sessionSetupResult: {},
                modelConfigId: undefined,
              })
            : Deferred.await(hungStart);
        },
        prompt: () => Deferred.await(hungPrompt),
        cancel: Effect.sync(() => {
          cancelCalled = true;
        }),
        handleExtNotification: () => Effect.void,
        handleExtRequest: () => Effect.void,
      } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];

      const runtime = yield* makeXAiPromptCompletionRuntime(baseRuntime);
      const promptFiber = yield* runtime
        .prompt({ prompt: [{ type: "text", text: "hi" }] })
        .pipe(Effect.forkChild);
      yield* Effect.yieldNow;

      yield* runtime.cancel;

      expect(cancelCalled).toBe(true);
      expect(startCount).toBe(1);
      expect((yield* Fiber.join(promptFiber)).stopReason).toBe("cancelled");
    }),
  );
});

describe("Grok exit_plan_mode capture (#8358)", () => {
  it("extracts plan markdown from exit_plan_mode payloads", () => {
    const decode = Schema.decodeUnknownSync(XAiExitPlanModeRequest);
    const direct = decode({
      sessionId: "session-1",
      toolCallId: "exit-1",
      planContent: "# Plan\n\n- do the thing\n",
    });
    expect(extractXAiExitPlanMarkdown(direct)).toBe("# Plan\n\n- do the thing");

    const wrapped = decode({
      method: "_x.ai/exit_plan_mode",
      params: {
        sessionId: "session-1",
        toolCallId: "exit-1",
        planContent: null,
      },
    });
    expect(extractXAiExitPlanMarkdown(wrapped, "  # fallback plan  ")).toBe("# fallback plan");
    expect(extractXAiExitPlanMarkdown(wrapped, "")).toBe(XAI_EMPTY_PLAN_MARKDOWN);
    expect(extractXAiExitPlanMarkdown(wrapped)).toBe(XAI_EMPTY_PLAN_MARKDOWN);
  });
  it("identifies Grok plan.md paths and extracts markdown from tool call data", () => {
    const home = "/home/ada";
    const linuxHost = { platform: "linux" as const, environment: {}, homeDirectory: home };
    const windowsHost = { platform: "win32" as const, environment: {}, homeDirectory: home };
    const grokHomeHost = {
      platform: "linux" as const,
      environment: { GROK_HOME: "/opt/grok-data" },
      homeDirectory: home,
    };
    const sessionPlan = `${home}/.grok/sessions/abc/plan.md`;
    const nestedSessionPlan = `${home}/.grok/sessions/%2Fhome%2Fproj/019fd20e-c563-70a0-b801-a6bc51815a9b/plan.md`;
    expect(isGrokPlanMarkdownPath(sessionPlan, linuxHost)).toBe(true);
    expect(isGrokPlanMarkdownPath(nestedSessionPlan, linuxHost)).toBe(true);
    expect(isGrokPlanMarkdownPath("~/.grok/sessions/abc/plan.md", linuxHost)).toBe(true);
    expect(isGrokPlanMarkdownPath("/tmp/mock-home/.grok/sessions/sess/plan.md", linuxHost)).toBe(
      true,
    );
    expect(isGrokPlanMarkdownPath("/home/other/.grok/sessions/sess/plan.md", linuxHost)).toBe(true);
    expect(isGrokPlanMarkdownPath("/HOME/other/.grok/sessions/sess/plan.md", linuxHost)).toBe(
      false,
    );
    expect(isGrokPlanMarkdownPath("C:/Users/other/.grok/sessions/id/plan.md", windowsHost)).toBe(
      true,
    );
    expect(isGrokPlanMarkdownPath("c:/users/OTHER/.GROK/SESSIONS/id/PLAN.MD", windowsHost)).toBe(
      true,
    );
    expect(
      isGrokPlanMarkdownPath("C:\\Users\\other\\.grok\\sessions\\id\\plan.md", windowsHost),
    ).toBe(true);
    expect(isGrokPlanMarkdownPath("/opt/grok-data/sessions/sess/plan.md", grokHomeHost)).toBe(true);
    expect(
      isGrokPlanMarkdownPath("/OPT/GROK-DATA/sessions/sess/plan.md", {
        platform: "win32",
        environment: { GROK_HOME: "/opt/grok-data" },
        homeDirectory: home,
      }),
    ).toBe(true);
    expect(isGrokPlanMarkdownPath("/OPT/GROK-DATA/sessions/sess/plan.md", grokHomeHost)).toBe(
      false,
    );
    // Workspace plan.md must not be treated as the session plan file.
    expect(isGrokPlanMarkdownPath("plan.md", linuxHost)).toBe(false);
    expect(isGrokPlanMarkdownPath("/repo/docs/plan.md", linuxHost)).toBe(false);
    expect(isGrokPlanMarkdownPath("/tmp/other.md", linuxHost)).toBe(false);
    expect(isGrokPlanMarkdownPath("/repo/.grok/sessions/example/plan.md", linuxHost)).toBe(false);
    expect(
      isGrokPlanMarkdownPath(`${home}/project/.grok/sessions/example/plan.md`, linuxHost),
    ).toBe(false);
    expect(
      isGrokPlanMarkdownPath("/home/other/.grok/sessions/../../project/plan.md", linuxHost),
    ).toBe(false);
    expect(
      isGrokPlanMarkdownPath("/home/other/.grok/sessions/foo/../../../project/plan.md", linuxHost),
    ).toBe(false);

    expect(
      extractGrokPlanMarkdownFromToolCallData(
        {
          rawInput: {
            file_path: sessionPlan,
            content: "# From rawInput\n\n- a\n",
          },
        },
        linuxHost,
      ),
    ).toBe("# From rawInput\n\n- a");

    expect(
      extractGrokPlanMarkdownFromToolCallData(
        {
          content: [
            {
              type: "diff",
              path: sessionPlan,
              oldText: "",
              newText: "# From diff\n\n- b\n",
            },
          ],
        },
        linuxHost,
      ),
    ).toBe("# From diff\n\n- b");

    expect(
      extractGrokPlanMarkdownFromToolCallData(
        {
          rawInput: { file_path: sessionPlan, content: "" },
          content: [
            {
              type: "diff",
              path: sessionPlan,
              oldText: "",
              newText: "# From diff after empty rawInput\n",
            },
          ],
        },
        linuxHost,
      ),
    ).toBe("# From diff after empty rawInput");

    expect(
      extractGrokPlanMarkdownFromToolCallData(
        {
          rawInput: { file_path: sessionPlan, content: "" },
        },
        linuxHost,
      ),
    ).toBe("");

    expect(
      extractGrokPlanMarkdownFromToolCallData(
        {
          content: [{ type: "diff", path: sessionPlan, oldText: "# old", newText: "" }],
        },
        linuxHost,
      ),
    ).toBe("");

    expect(
      extractGrokPlanMarkdownFromToolCallData(
        {
          rawInput: { file_path: "/tmp/readme.md", content: "nope" },
        },
        linuxHost,
      ),
    ).toBeUndefined();

    expect(
      extractGrokPlanMarkdownFromToolCallData(
        {
          rawInput: { file_path: "/repo/docs/plan.md", content: "# Project plan\n" },
        },
        linuxHost,
      ),
    ).toBeUndefined();
  });
});
