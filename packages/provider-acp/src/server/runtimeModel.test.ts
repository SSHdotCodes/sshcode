import { describe, expect, it } from "vite-plus/test";

import type * as EffectAcpSchema from "effect-acp/compat";

import {
  decideToolCallUpdateEmission,
  applyAcpAgentTerminalUpdate,
  acpContentBlockDisplayText,
  acpMcpDispatch,
  acpViewedImage,
  embeddedTerminalIdsFromSessionUpdate,
  extractMcpToolCallIdentity,
  extractModelConfigId,
  makeAcpAgentTerminals,
  mergeToolCallState,
  parsePermissionRequest,
  withTrackedPermissionToolCall,
  parseSessionModeState,
  parseSessionUpdateEvent,
  sessionModelStateFromInitialize,
  sessionUpdateCountsAsLoadReplayActivity,
  sessionUpdateIsReplay,
  syntheticLoadSessionResponseFromInitialize,
  toolCallProgressLength,
  toolCallVisibleOutputChanged,
  type AcpToolCallState,
} from "./runtimeModel.ts";

describe("AcpRuntimeModel", () => {
  it("preserves large streamed messages and marks truncated tool output", () => {
    const text = `${"a".repeat(65_536)}TAIL`;
    const parsed = parseSessionUpdateEvent({
      sessionId: "session",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      },
    });
    expect(
      parsed.events
        .flatMap((event) => (event._tag === "ContentDelta" ? [event.text] : []))
        .join(""),
    ).toBe(text);
    const tool = parseSessionUpdateEvent({
      sessionId: "session",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tool",
        title: "command",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text } }],
      },
    });
    const serialized = JSON.stringify(tool.events);
    expect(serialized).toContain("TAIL");
    expect(serialized).toContain("Earlier output truncated");
  });

  it("treats a cancelled tool as failed", () => {
    const parsed = parseSessionUpdateEvent({
      sessionId: "session",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "tool",
        status: "cancelled",
      },
    });
    expect(parsed.events[0]).toMatchObject({
      _tag: "ToolCallUpdated",
      toolCall: { status: "failed" },
    });
  });

  it("keeps the command from a shell preview after the agent replaces it with output", () => {
    const parse = (update: EffectAcpSchema.SessionNotification["update"]) =>
      parseSessionUpdateEvent({ sessionId: "session", update }).events.find(
        (event) => event._tag === "ToolCallUpdated",
      )?.toolCall;
    const start = parse({
      sessionUpdate: "tool_call",
      toolCallId: "shell-1",
      title: "Run tests",
      kind: "execute",
      status: "pending",
      content: [{ type: "content", content: { type: "text", text: "$ python3 -m unittest -q" } }],
    });
    const output = [
      { type: "content", content: { type: "text", text: "$ example output" } },
    ] as const;
    const complete = parse({
      sessionUpdate: "tool_call_update",
      toolCallId: "shell-1",
      kind: "execute",
      status: "completed",
      content: output,
    });

    expect(complete?.command).toBeUndefined();
    expect(mergeToolCallState(start, complete!)).toMatchObject({
      command: "python3 -m unittest -q",
      status: "completed",
      data: { content: output },
    });
  });

  it("parses session mode state from typed ACP session setup responses", () => {
    const modeState = parseSessionModeState({
      sessionId: "session-1",
      modes: {
        currentModeId: " code ",
        availableModes: [
          { id: " ask ", name: " Ask ", description: " Request approval " },
          { id: " code ", name: " Code " },
        ],
      },
      configOptions: [],
    } satisfies EffectAcpSchema.NewSessionResponse);

    expect(modeState).toEqual({
      currentModeId: "code",
      availableModes: [
        { id: "ask", name: "Ask", description: "Request approval" },
        { id: "code", name: "Code" },
      ],
    });
  });

  it("extracts the model config id from typed ACP config options", () => {
    const modelConfigId = extractModelConfigId({
      sessionId: "session-1",
      configOptions: [
        {
          id: "approval",
          name: "Approval Mode",
          category: "permission",
          type: "select",
          currentValue: "ask",
          options: [{ value: "ask", name: "Ask" }],
        },
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "default",
          options: [{ value: "default", name: "Auto" }],
        },
      ],
    } satisfies EffectAcpSchema.NewSessionResponse);

    expect(modelConfigId).toBe("model");
  });

  it("detects Grok session replay updates from _meta.isReplay", () => {
    expect(
      sessionUpdateIsReplay({
        _meta: { isReplay: true },
        sessionId: "session-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "replayed" },
        },
      } satisfies EffectAcpSchema.SessionNotification),
    ).toBe(true);
    expect(
      sessionUpdateIsReplay({
        sessionId: "session-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "live" },
        },
      } satisfies EffectAcpSchema.SessionNotification),
    ).toBe(false);
  });

  it("ignores Grok keepalive chunks when tracking session/load replay activity", () => {
    expect(
      sessionUpdateCountsAsLoadReplayActivity({
        sessionId: "session-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "" },
        },
      } satisfies EffectAcpSchema.SessionNotification),
    ).toBe(false);
    expect(
      sessionUpdateCountsAsLoadReplayActivity({
        _meta: { isReplay: true },
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "replay-tool",
          title: "Replay",
          kind: "search",
          status: "completed",
        },
      } satisfies EffectAcpSchema.SessionNotification),
    ).toBe(true);
  });

  it("ignores load-replay activity from other sessions while a load gate is active", () => {
    expect(
      sessionUpdateCountsAsLoadReplayActivity(
        {
          sessionId: "session-other",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "unrelated" },
          },
        } satisfies EffectAcpSchema.SessionNotification,
        "session-loading",
      ),
    ).toBe(false);
    expect(
      sessionUpdateCountsAsLoadReplayActivity(
        {
          sessionId: "session-loading",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "replay" },
          },
        } satisfies EffectAcpSchema.SessionNotification,
        "session-loading",
      ),
    ).toBe(true);
  });

  it("counts mode/config/session/usage updates as load-replay activity", () => {
    expect(
      sessionUpdateCountsAsLoadReplayActivity({
        sessionId: "session-1",
        update: {
          sessionUpdate: "current_mode_update",
          currentModeId: "code",
        },
      } satisfies EffectAcpSchema.SessionNotification),
    ).toBe(true);
    expect(
      sessionUpdateCountsAsLoadReplayActivity({
        sessionId: "session-1",
        update: {
          sessionUpdate: "config_option_update",
          configOptions: [],
        },
      } satisfies EffectAcpSchema.SessionNotification),
    ).toBe(true);
    expect(
      sessionUpdateCountsAsLoadReplayActivity({
        sessionId: "session-1",
        update: {
          sessionUpdate: "session_info_update",
          title: "Restored",
        },
      } satisfies EffectAcpSchema.SessionNotification),
    ).toBe(true);
    expect(
      sessionUpdateCountsAsLoadReplayActivity({
        sessionId: "session-1",
        update: {
          sessionUpdate: "usage_update",
          used: 1,
          size: 10,
        },
      } satisfies EffectAcpSchema.SessionNotification),
    ).toBe(true);
  });

  it("ignores malformed initialize mode state in synthetic load responses", () => {
    const response = syntheticLoadSessionResponseFromInitialize({
      protocolVersion: 1,
      _meta: {
        modeState: {
          currentModeId: "code",
          availableModes: [{ id: "code", name: 12 }],
        },
      },
    } as EffectAcpSchema.InitializeResponse);

    expect(response.modes).toBeUndefined();
    expect(response._meta).toMatchObject({ t3SessionLoadReady: "replay_idle" });
  });

  it("builds a synthetic load response with initialize mode state", () => {
    const response = syntheticLoadSessionResponseFromInitialize({
      protocolVersion: 1,
      _meta: {
        modeState: {
          currentModeId: "code",
          availableModes: [
            { id: "ask", name: "Ask" },
            { id: "code", name: "Code" },
          ],
        },
      },
    } satisfies EffectAcpSchema.InitializeResponse);

    expect(response.modes?.currentModeId).toBe("code");
    expect(response.modes?.availableModes).toHaveLength(2);
  });

  it("keeps initialize mode state whose modes have null descriptions", () => {
    const response = syntheticLoadSessionResponseFromInitialize({
      protocolVersion: 1,
      _meta: {
        modeState: {
          currentModeId: "code",
          availableModes: [
            { id: "ask", name: "Ask", description: null },
            { id: "code", name: "Code", description: "Edit files", _meta: null },
          ],
          _meta: null,
        },
      },
    } satisfies EffectAcpSchema.InitializeResponse);

    expect(parseSessionModeState(response)).toEqual({
      currentModeId: "code",
      availableModes: [
        { id: "ask", name: "Ask" },
        { id: "code", name: "Code", description: "Edit files" },
      ],
    });
  });

  it("reads initialize model state and ignores malformed model state", () => {
    const modelState = {
      currentModelId: "grok-4.7",
      availableModels: [
        {
          modelId: "grok-4.7",
          name: "Grok 4.7",
          description: null,
          _meta: { reasoningEfforts: [{ id: "high", default: true }] },
        },
        { modelId: "grok-4.6", name: "Grok 4.6" },
      ],
    };

    expect(sessionModelStateFromInitialize({ protocolVersion: 1, _meta: { modelState } })).toEqual(
      modelState,
    );
    expect(
      sessionModelStateFromInitialize({
        protocolVersion: 1,
        _meta: {
          modelState: { currentModelId: "grok-4.7", availableModels: [{ modelId: "grok-4.7" }] },
        },
      }),
    ).toBeUndefined();
    expect(
      sessionModelStateFromInitialize({
        protocolVersion: 1,
        _meta: { modelState: { ...modelState, _meta: "not an object" } },
      }),
    ).toBeUndefined();
  });

  it("projects typed ACP tool call updates into runtime events", () => {
    const created = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tool-1",
        title: "Terminal",
        kind: "execute",
        status: "pending",
        rawInput: {
          executable: "bun",
          args: ["run", "typecheck"],
        },
        content: [
          {
            type: "content",
            content: {
              type: "text",
              text: "Running checks",
            },
          },
        ],
      },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(created.events).toEqual([
      {
        _tag: "ToolCallUpdated",
        toolCall: {
          toolCallId: "tool-1",
          kind: "execute",
          title: "Ran command",
          status: "pending",
          command: "bun run typecheck",
          detail: "bun run typecheck",
          data: {
            toolCallId: "tool-1",
            kind: "execute",
            title: "Terminal",
            command: "bun run typecheck",
            rawInput: {
              executable: "bun",
              args: ["run", "typecheck"],
            },
            content: [
              {
                type: "content",
                content: {
                  type: "text",
                  text: "Running checks",
                },
              },
            ],
          },
        },
        rawPayload: {
          sessionId: "session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tool-1",
            title: "Terminal",
            kind: "execute",
            status: "pending",
            rawInput: {
              executable: "bun",
              args: ["run", "typecheck"],
            },
            content: [
              {
                type: "content",
                content: {
                  type: "text",
                  text: "Running checks",
                },
              },
            ],
          },
        },
      },
    ]);

    const updated = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "tool-1",
        status: "completed",
        rawOutput: { exitCode: 0 },
      },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(updated.events).toHaveLength(1);
    expect(updated.events[0]?._tag).toBe("ToolCallUpdated");
    const createdEvent = created.events[0];
    const updatedEvent = updated.events[0];
    if (createdEvent?._tag === "ToolCallUpdated" && updatedEvent?._tag === "ToolCallUpdated") {
      expect(mergeToolCallState(createdEvent.toolCall, updatedEvent.toolCall)).toMatchObject({
        toolCallId: "tool-1",
        status: "completed",
        title: "Ran command",
        detail: "bun run typecheck",
        command: "bun run typecheck",
      });
    }
  });

  it("keeps a tool's title when its final update carries only output (Kimi CLI)", () => {
    const toolCall = (update: Record<string, unknown>) => {
      const parsed = parseSessionUpdateEvent({
        sessionId: "session-1",
        update: { sessionUpdate: "tool_call_update", toolCallId: "shell-1", ...update },
      } as EffectAcpSchema.SessionNotification);
      const event = parsed.events.find((candidate) => candidate._tag === "ToolCallUpdated");
      if (!event || event._tag !== "ToolCallUpdated") {
        throw new Error("expected a tool call update");
      }
      return event.toolCall;
    };

    const titled = toolCall({ title: "Shell: echo hello", status: "in_progress" });
    const finished = toolCall({
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "hello\n" } }],
    });
    expect(finished.title).toBeUndefined();
    expect(mergeToolCallState(titled, finished)).toMatchObject({
      title: "Shell: echo hello",
      status: "completed",
    });
    // Mistral Vibe repeats the kind.
    const waiting = toolCall({
      title: "Waiting for background work",
      kind: "other",
      status: "in_progress",
    });
    const waited = toolCall({ kind: "other", status: "completed", rawOutput: { type: "success" } });
    expect(mergeToolCallState(waiting, waited)).toMatchObject({
      title: "Waiting for background work",
      status: "completed",
    });
    // MiniMax Code sends a command's input by itself.
    const bash = toolCall({ title: "bash", kind: "execute" });
    const running = toolCall({ status: "in_progress", rawInput: { command: "echo 42" } });
    expect(mergeToolCallState(bash, running)).toMatchObject({
      title: "Ran command",
      command: "echo 42",
    });
  });

  it("ends a tool call that ACP reports as cancelled", () => {
    const toolCall = (status: EffectAcpSchema.ToolCallStatus) => {
      const parsed = parseSessionUpdateEvent({
        sessionId: "session-1",
        update: {
          sessionUpdate: status === "in_progress" ? "tool_call" : "tool_call_update",
          toolCallId: "tool-1",
          title: "Run `sleep 60`",
          kind: "execute",
          status,
        },
      } as EffectAcpSchema.SessionNotification);
      const event = parsed.events[0];
      if (event?._tag !== "ToolCallUpdated") {
        throw new Error("expected a tool call update");
      }
      return event.toolCall;
    };

    const running = toolCall("in_progress");
    const cancelled = mergeToolCallState(running, toolCall("cancelled"));
    expect(cancelled.status).toBe("failed");
    expect(
      decideToolCallUpdateEmission({
        previous: running,
        next: cancelled,
        lastEmittedDetailLength: 0,
        skippedSinceEmit: 0,
      }).emit,
    ).toBe(true);
  });

  it("clears prior ACP locations when an update explicitly replaces them", () => {
    const toolCall = (locations?: EffectAcpSchema.ToolCallLocation[] | null) => {
      const parsed = parseSessionUpdateEvent({
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "read-1",
          ...(locations === undefined ? {} : { locations }),
        },
      } satisfies EffectAcpSchema.SessionNotification);
      const event = parsed.events.find((candidate) => candidate._tag === "ToolCallUpdated");
      if (!event || event._tag !== "ToolCallUpdated") {
        throw new Error("expected a tool call update");
      }
      return event.toolCall;
    };

    const created = toolCall([{ path: "README" }]);
    expect(mergeToolCallState(created, toolCall()).data.locations).toEqual([{ path: "README" }]);
    const cleared = mergeToolCallState(created, toolCall([]));
    expect(cleared.data.locations).toEqual([]);
    expect(mergeToolCallState(created, toolCall(null)).data.locations).toEqual([]);
    const emits = (previous: AcpToolCallState, next: AcpToolCallState) =>
      decideToolCallUpdateEmission({
        previous,
        next,
        lastEmittedDetailLength: 0,
        skippedSinceEmit: 0,
      }).emit;
    expect(emits(created, cleared)).toBe(true);
    expect(toolCallVisibleOutputChanged(created, cleared)).toBe(true);
    const relocated = mergeToolCallState(cleared, toolCall([{ path: "/workspace/src/app.ts" }]));
    expect(emits(cleared, relocated)).toBe(true);
    expect(toolCallVisibleOutputChanged(cleared, relocated)).toBe(true);
    const repeated = mergeToolCallState(relocated, toolCall([{ path: "/workspace/src/app.ts" }]));
    expect(emits(relocated, repeated)).toBe(false);
    expect(toolCallVisibleOutputChanged(relocated, repeated)).toBe(false);
  });

  it("trims padded current mode updates before emitting a mode change", () => {
    const result = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "current_mode_update",
        currentModeId: " code ",
      },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(result.modeId).toBe("code");
    expect(result.events).toEqual([
      {
        _tag: "ModeChanged",
        modeId: "code",
      },
    ]);
  });

  it("clears explicitly nulled ACP v2 tool call fields and replaces raw input", () => {
    const toolCall = (update: Omit<EffectAcpSchema.ToolCallUpdate, "toolCallId">) => {
      const parsed = parseSessionUpdateEvent({
        sessionId: "session-1",
        update: { sessionUpdate: "tool_call_update", toolCallId: "call-1", ...update },
      } satisfies EffectAcpSchema.SessionNotification);
      const event = parsed.events.find((candidate) => candidate._tag === "ToolCallUpdated");
      if (!event || event._tag !== "ToolCallUpdated") {
        throw new Error("expected a tool call update");
      }
      return event.toolCall;
    };

    const created = toolCall({
      name: "old-name",
      title: "Old title",
      kind: "read",
      status: "in_progress",
      content: [{ type: "content", content: { type: "text", text: "old output" } }],
      rawInput: { path: "old.txt", obsolete: true },
      _meta: { old: true },
    });

    expect(
      mergeToolCallState(created, toolCall({ rawInput: { path: "new.txt" } })).data.rawInput,
    ).toEqual({ path: "new.txt" });

    const cleared = mergeToolCallState(
      created,
      toolCall({
        name: null,
        title: null,
        kind: null,
        status: null,
        content: null,
        rawInput: null,
        _meta: null,
      }),
    );
    const { name, title, kind, content, rawInput, meta } = cleared.data;
    expect({ name, title, kind, content, rawInput, meta }).toEqual({});
    expect({ kind: cleared.kind, title: cleared.title, status: cleared.status }).toEqual({});
  });

  it("forwards an empty ACP v1 plan to clear previous entries", () => {
    const entries = [
      [{ content: "Inspect state", priority: "high" as const, status: "pending" as const }],
      [],
    ] as const;
    const updates = entries.flatMap(
      (plan) =>
        parseSessionUpdateEvent({
          sessionId: "session-1",
          update: { sessionUpdate: "plan", entries: plan },
        }).events,
    );

    expect(updates).toMatchObject([
      {
        _tag: "PlanUpdated",
        payload: {
          nativePlanId: "legacy",
          kind: "items",
          plan: [{ step: "Inspect state", status: "pending" }],
        },
      },
      {
        _tag: "PlanUpdated",
        payload: { nativePlanId: "legacy", kind: "items", plan: [] },
      },
    ]);
  });

  it("projects typed ACP plan and content updates", () => {
    const planResult = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "plan",
        entries: [
          { content: " Inspect state ", priority: "high", status: "completed" },
          { content: "", priority: "medium", status: "in_progress" },
        ],
      },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(planResult.events).toEqual([
      {
        _tag: "PlanUpdated",
        payload: {
          nativePlanId: "legacy",
          kind: "items",
          plan: [
            { step: "Inspect state", status: "completed" },
            { step: "Step 2", status: "inProgress" },
          ],
        },
        rawPayload: {
          sessionId: "session-1",
          update: {
            sessionUpdate: "plan",
            entries: [
              { content: " Inspect state ", priority: "high", status: "completed" },
              { content: "", priority: "medium", status: "in_progress" },
            ],
          },
        },
      },
    ]);

    const contentResult = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: "hello from acp",
        },
      },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(contentResult.events).toEqual([
      {
        _tag: "ContentDelta",
        text: "hello from acp",
        rawPayload: {
          sessionId: "session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: "hello from acp",
            },
          },
        },
      },
    ]);
  });

  it("keeps thought chunks separate from assistant text", () => {
    const notification = {
      sessionId: "session-1",
      update: {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "Inspect the current implementation first." },
      },
    } satisfies EffectAcpSchema.SessionNotification;

    expect(parseSessionUpdateEvent(notification).events).toEqual([
      {
        _tag: "ThoughtDelta",
        text: "Inspect the current implementation first.",
        rawPayload: notification,
      },
    ]);
  });

  it("preserves native command inputs and empty command lists", () => {
    const availableCommands = [
      { name: "plan", description: "Plan a task", input: { type: "text", hint: "task" } },
      { name: "logout", description: "Sign out" },
    ] satisfies ReadonlyArray<EffectAcpSchema.AvailableCommand>;

    for (const commands of [availableCommands, []]) {
      const notification = {
        sessionId: "session-1",
        update: { sessionUpdate: "available_commands_update", availableCommands: commands },
      } satisfies EffectAcpSchema.SessionNotification;
      expect(parseSessionUpdateEvent(notification).events).toEqual([
        {
          _tag: "AvailableCommandsUpdated",
          availableCommands: commands,
          rawPayload: notification,
        },
      ]);
    }
  });

  it("keeps permission request parsing compatible with loose extension payloads", () => {
    const request = parsePermissionRequest({
      sessionId: "session-1",
      options: [
        {
          optionId: "allow-once",
          name: "Allow once",
          kind: "allow_once",
        },
      ],
      toolCall: {
        toolCallId: "tool-1",
        title: "`cat package.json`",
        kind: "execute",
        status: "pending",
        content: [
          {
            type: "content",
            content: {
              type: "text",
              text: "Not in allowlist",
            },
          },
        ],
      },
    });

    expect(request).toMatchObject({
      kind: "execute",
      detail: "cat package.json",
      toolCall: {
        toolCallId: "tool-1",
        kind: "execute",
        status: "pending",
        command: "cat package.json",
      },
    });
  });

  it("preserves the raw command even when it ends with whitespace", () => {
    const command = "  printf x\necho tail  ";
    expect(
      parsePermissionRequest({
        sessionId: "session-1",
        options: [],
        toolCall: {
          toolCallId: "shell",
          kind: "execute",
          title: "Run shell",
          rawInput: { command },
        },
      }).detail,
    ).toBe(command);
  });

  it("shows what the agent calls a command whose input it does not know", () => {
    expect(
      parsePermissionRequest({
        sessionId: "session-1",
        options: [],
        toolCall: {
          toolCallId: "shell",
          kind: "execute",
          title: "rm -rf build",
          rawInput: { CommandLine: "rm -rf build" },
        },
      }).detail,
    ).toBe("rm -rf build");
  });

  it.each([
    ["`cat package.json`", "cat package.json"],
    ["Run `npm test`", "npm test"],
    ["Running command: `npm test`", "npm test"],
    ["```\nrm -rf build\n```", "rm -rf build"],
    // Backticks inside a command are its own.
    ["`echo `whoami` && rm -rf build`", "echo `whoami` && rm -rf build"],
    ["rm -rf `cat list.txt`", "rm -rf `cat list.txt`"],
    ["Run `cd build` then `rm -rf out`", "Run `cd build` then `rm -rf out`"],
    ["Run `npm test` in /srv/app", "Run `npm test` in /srv/app"],
  ])("asks about the whole command when only the title %s names it", (title, detail) => {
    expect(
      parsePermissionRequest({
        sessionId: "session-1",
        options: [],
        toolCall: { toolCallId: "shell", kind: "execute", title },
      }).detail,
    ).toBe(detail);
  });

  it("shows edit targets from locations and raw input before a generic title", () => {
    expect(
      parsePermissionRequest({
        sessionId: "session-1",
        options: [],
        toolCall: {
          toolCallId: "edit",
          kind: "edit",
          title: "Update configuration",
          locations: [{ path: "src/config.ts" }, { path: "src/config.test.ts" }],
          rawInput: { file_path: "src/config.ts" },
        },
      }).detail,
    ).toEqual("src/config.ts\nsrc/config.test.ts");
  });

  it("keeps an explicit permission request kind over the tracked tool call's kind", () => {
    const request = withTrackedPermissionToolCall(
      {
        sessionId: "session-1",
        options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
        toolCall: { toolCallId: "tool-1", kind: "read" },
      },
      {
        toolCallId: "tool-1",
        kind: "execute",
        data: { toolCallId: "tool-1", title: "git status", rawInput: { command: "git status" } },
      },
    );

    expect(parsePermissionRequest(request)).toMatchObject({ kind: "read", detail: "git status" });
  });

  it("keeps explicitly cleared permission request fields over the tracked tool call", () => {
    const request = withTrackedPermissionToolCall(
      {
        sessionId: "session-1",
        options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
        toolCall: { toolCallId: "tool-1", kind: null, title: null, rawInput: null },
      },
      {
        toolCallId: "tool-1",
        kind: "execute",
        data: { toolCallId: "tool-1", title: "git status", rawInput: { command: "git status" } },
      },
    );

    expect(parsePermissionRequest(request).kind).toBe("unknown");
  });

  it("bounds an oversized cumulative tool_call_update content buffer to a tail window", () => {
    // Mirrors Grok's ACP CLI resending the ENTIRE accumulated terminal output on every
    // tool_call_update notification instead of a delta (see upstream #6556).
    const hugeText = Array.from({ length: 2_000 }, (_, i) => `line ${i}: ${"x".repeat(50)}`).join(
      "\n",
    );
    expect(hugeText.length).toBeGreaterThan(60_000);

    const result = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        // Real ACP `tool_call_update` deltas typically omit `title` (already established by
        // the initial `tool_call`); that is also the shape that surfaces raw content as detail.
        sessionUpdate: "tool_call_update",
        toolCallId: "tool-1",
        kind: "other",
        status: "in_progress",
        content: [{ type: "content", content: { type: "text", text: hugeText } }],
      },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(result.events).toHaveLength(1);
    const event = result.events[0];
    if (event?._tag !== "ToolCallUpdated") {
      throw new Error("expected a ToolCallUpdated event");
    }

    expect(event.toolCall.detail).toBeDefined();
    const detail = event.toolCall.detail!;
    // 8000 chars of tail plus the truncation marker, regardless of input size.
    expect(detail.length).toBe(8_028);
    expect(detail.startsWith("[Earlier output truncated]")).toBe(true);
    expect(detail.endsWith(hugeText.slice(-100))).toBe(true);

    // The raw payload threaded through for logging/persistence must not smuggle the full
    // cumulative buffer back in either.
    const rawUpdate = (
      event.rawPayload as {
        readonly update: {
          readonly content: ReadonlyArray<{ readonly content: { text: string } }>;
        };
      }
    ).update;
    expect(rawUpdate.content[0]?.content.text.length).toBeLessThan(8_100);
    expect(JSON.stringify(event).length).toBeLessThan(hugeText.length);
  });

  it("coalesces 1000 rapid cumulative tool_call_update notifications for a redrawing progress bar", () => {
    let previous: AcpToolCallState | undefined;
    let lastEmittedDetailLength: number | undefined;
    let skippedSinceEmit = 0;
    let emittedCount = 0;
    let emittedBytes = 0;
    let notificationBytes = 0;
    let largestEmittedEventBytes = 0;
    let finalDetail: string | undefined;
    let cumulativeBuffer = "";

    for (let i = 0; i < 1_000; i += 1) {
      // Grok resends the FULL accumulated buffer, not a delta, on every redraw.
      cumulativeBuffer += `frame ${i}: ${"#".repeat(50)}\n`;
      const isLast = i === 999;

      const notification = {
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tool-1",
          kind: "other",
          status: isLast ? "completed" : "in_progress",
          content: [{ type: "content", content: { type: "text", text: cumulativeBuffer } }],
        },
      } satisfies EffectAcpSchema.SessionNotification;
      notificationBytes += JSON.stringify(notification).length;

      const { events } = parseSessionUpdateEvent(notification);

      const event = events[0];
      if (event?._tag !== "ToolCallUpdated") {
        continue;
      }

      const merged = mergeToolCallState(previous, event.toolCall);
      const decision = decideToolCallUpdateEmission({
        previous,
        next: merged,
        lastEmittedDetailLength,
        skippedSinceEmit,
      });
      previous = merged;
      skippedSinceEmit = decision.skippedSinceEmit;
      if (decision.emit) {
        emittedCount += 1;
        const eventBytes = JSON.stringify({
          toolCall: merged,
          rawPayload: event.rawPayload,
        }).length;
        emittedBytes += eventBytes;
        largestEmittedEventBytes = Math.max(largestEmittedEventBytes, eventBytes);
        lastEmittedDetailLength = merged.detail?.length;
        finalDetail = merged.detail;
      }
    }

    // The flood as the CLI sends it: 1000 cumulative redraws, ~31.6 MB of JSON.
    expect(notificationBytes).toBeGreaterThan(31_000_000);

    // 1000 cumulative redraws collapse into a fixed, small number of runtime events...
    expect(emittedCount).toBe(114);
    // ...each individually bounded, no matter how long the tool call runs...
    expect(largestEmittedEventBytes).toBeLessThan(25_000);
    // ...so the whole flooding tool call costs ~2.5 MB of runtime events instead of ~31.6 MB.
    expect(emittedBytes).toBeLessThan(2_600_000);
    // ...while the FINAL state (forced by the completed status) still reflects the real,
    // latest output rather than a stale coalesced value.
    expect(finalDetail).toBeDefined();
    expect(finalDetail?.endsWith(`frame 999: ${"#".repeat(50)}`)).toBe(true);
  });

  it("keeps non-text tool call content entries in order when bounding oversized text", () => {
    const hugePrefix = "x".repeat(25_000);
    const hugeTail = "y".repeat(25_000);
    const { events } = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "tool-1",
        kind: "edit",
        status: "in_progress",
        content: [
          { type: "content", content: { type: "text", text: hugePrefix } },
          { type: "diff", path: "/repo/file.ts", oldText: "before", newText: "after" },
          { type: "content", content: { type: "text", text: hugeTail } },
          { type: "diff", path: "/repo/other.ts", oldText: "old", newText: "new" },
          { type: "content", content: { type: "text", text: "   " } },
        ],
      },
    } satisfies EffectAcpSchema.SessionNotification);

    const event = events[0];
    if (event?._tag !== "ToolCallUpdated") {
      throw new Error("expected a ToolCallUpdated event");
    }
    const content = event.toolCall.data.content as ReadonlyArray<EffectAcpSchema.ToolCallContent>;
    expect(content).toHaveLength(3);
    expect(content[0]).toEqual({
      type: "diff",
      path: "/repo/file.ts",
      oldText: "before",
      newText: "after",
    });
    const lastEntry = content[1];
    if (lastEntry?.type !== "content" || lastEntry.content.type !== "text") {
      throw new Error("expected a bounded text entry");
    }
    expect(lastEntry.content.text.length).toBeLessThan(8_100);
    expect(lastEntry.content.text.endsWith(hugeTail.slice(-100))).toBe(true);
    expect(content[2]).toEqual({
      type: "diff",
      path: "/repo/other.ts",
      oldText: "old",
      newText: "new",
    });
  });

  it("keeps a retained tail on the original text entries around non-text content", () => {
    const prefix = "a".repeat(4_000);
    const suffix = "b".repeat(5_000);
    const { events } = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "tool-1",
        kind: "edit",
        status: "in_progress",
        content: [
          { type: "content", content: { type: "text", text: prefix } },
          { type: "diff", path: "/repo/file.ts", oldText: "before", newText: "after" },
          { type: "content", content: { type: "text", text: suffix } },
        ],
      },
    } satisfies EffectAcpSchema.SessionNotification);

    const event = events[0];
    if (event?._tag !== "ToolCallUpdated") {
      throw new Error("expected a ToolCallUpdated event");
    }
    const content = event.toolCall.data.content as ReadonlyArray<EffectAcpSchema.ToolCallContent>;
    expect(content).toHaveLength(3);
    const firstText = content[0];
    if (firstText?.type !== "content" || firstText.content.type !== "text") {
      throw new Error("expected a bounded prefix text entry");
    }
    expect(firstText.content.text.startsWith("[Earlier output truncated]")).toBe(true);
    expect(firstText.content.text.endsWith("a".repeat(100))).toBe(true);
    expect(content[1]).toEqual({
      type: "diff",
      path: "/repo/file.ts",
      oldText: "before",
      newText: "after",
    });
    expect(content[2]).toEqual({
      type: "content",
      content: { type: "text", text: suffix },
    });
  });

  it("bounds oversized whitespace-only tool call content that has no trimmed text", () => {
    // Whitespace-only entries are skipped when extracting display text (`chunks.length === 0`)
    // and used to be returned unchanged, which let a redrawing terminal persist unbounded
    // buffers on `toolCall.data.content` and `rawPayload`.
    const hugeWhitespace = " \n\t".repeat(30_000);
    expect(hugeWhitespace.length).toBeGreaterThan(60_000);

    const { events } = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "tool-1",
        kind: "other",
        status: "in_progress",
        content: [{ type: "content", content: { type: "text", text: hugeWhitespace } }],
      },
    } satisfies EffectAcpSchema.SessionNotification);

    const event = events[0];
    if (event?._tag !== "ToolCallUpdated") {
      throw new Error("expected a ToolCallUpdated event");
    }

    expect(event.toolCall.detail).toBeUndefined();
    const content = event.toolCall.data.content as ReadonlyArray<EffectAcpSchema.ToolCallContent>;
    const textEntry = content[0];
    if (textEntry?.type !== "content" || textEntry.content.type !== "text") {
      throw new Error("expected a bounded text entry");
    }
    expect(textEntry.content.text.length).toBeLessThan(8_100);
    expect(textEntry.content.text.startsWith("[Earlier output truncated]")).toBe(true);

    const rawUpdate = (
      event.rawPayload as {
        readonly update: {
          readonly content: ReadonlyArray<{ readonly content: { text: string } }>;
        };
      }
    ).update;
    expect(rawUpdate.content[0]?.content.text.length).toBeLessThan(8_100);
    expect(JSON.stringify(event).length).toBeLessThan(hugeWhitespace.length);
  });

  it("bounds oversized whitespace-padded text entries even when trimmed content fits", () => {
    const padded = `${" ".repeat(40_000)}ok${" ".repeat(40_000)}`;
    expect(padded.length).toBeGreaterThan(60_000);

    const { events } = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "tool-1",
        kind: "other",
        status: "in_progress",
        content: [{ type: "content", content: { type: "text", text: padded } }],
      },
    } satisfies EffectAcpSchema.SessionNotification);

    const event = events[0];
    if (event?._tag !== "ToolCallUpdated") {
      throw new Error("expected a ToolCallUpdated event");
    }

    expect(event.toolCall.detail).toBe("ok");
    const content = event.toolCall.data.content as ReadonlyArray<EffectAcpSchema.ToolCallContent>;
    const textEntry = content[0];
    if (textEntry?.type !== "content" || textEntry.content.type !== "text") {
      throw new Error("expected a bounded text entry");
    }
    expect(textEntry.content.text).toBe("ok");

    const rawUpdate = (
      event.rawPayload as {
        readonly update: {
          readonly content: ReadonlyArray<{ readonly content: { text: string } }>;
        };
      }
    ).update;
    expect(rawUpdate.content[0]?.content.text).toBe("ok");
    expect(JSON.stringify(event).length).toBeLessThan(padded.length);
  });

  describe("decideToolCallUpdateEmission", () => {
    const toolCall = (detail: string | undefined, status?: AcpToolCallState["status"]) =>
      ({
        toolCallId: "tool-1",
        title: "Grok Tool",
        ...(status ? { status } : {}),
        ...(detail ? { detail } : {}),
        data: {},
      }) satisfies AcpToolCallState;

    it("emits the first in-progress tool_call even when it has no detail", () => {
      expect(
        decideToolCallUpdateEmission({
          previous: undefined,
          next: { toolCallId: "tool-1", title: "Grok Tool", status: "pending", data: {} },
          lastEmittedDetailLength: undefined,
          skippedSinceEmit: 0,
        }),
      ).toEqual({ emit: true, skippedSinceEmit: 0 });
    });

    it("holds progress to one emission a second but never a final state", () => {
      const grown = "x".repeat(4_000);
      const decide = (nowMs: number, next = toolCall(grown, "inProgress")) =>
        decideToolCallUpdateEmission({
          previous: toolCall("x", "inProgress"),
          next,
          lastEmittedDetailLength: 1,
          skippedSinceEmit: 0,
          nowMs,
          lastEmittedAtMs: 10_000,
        }).emit;
      expect(decide(10_400)).toBe(false);
      expect(decide(11_000)).toBe(true);
      expect(decide(10_400, toolCall(grown, "completed"))).toBe(true);
    });

    it("always emits terminal (completed/failed) status updates regardless of growth", () => {
      expect(
        decideToolCallUpdateEmission({
          previous: toolCall("same", "inProgress"),
          next: toolCall("same", "completed"),
          lastEmittedDetailLength: 4,
          skippedSinceEmit: 0,
        }),
      ).toEqual({ emit: true, skippedSinceEmit: 0 });

      expect(
        decideToolCallUpdateEmission({
          previous: toolCall("same", "inProgress"),
          next: toolCall("same", "failed"),
          lastEmittedDetailLength: 4,
          skippedSinceEmit: 3,
        }),
      ).toEqual({ emit: true, skippedSinceEmit: 0 });
    });

    it("skips updates whose bounded detail did not change", () => {
      const previous = toolCall("frame 1", "inProgress");
      expect(
        decideToolCallUpdateEmission({
          previous,
          next: previous,
          lastEmittedDetailLength: 7,
          skippedSinceEmit: 0,
        }),
      ).toEqual({ emit: false, skippedSinceEmit: 0 });
    });

    it("coalesces command-tool updates whose content grew while detail stayed the command", () => {
      const commandCall = (stdout: string): AcpToolCallState => ({
        toolCallId: "tool-1",
        title: "Ran command",
        status: "inProgress",
        command: "ls",
        detail: "ls",
        data: {
          command: "ls",
          content: [{ type: "content", content: { type: "text", text: stdout } }],
        },
      });

      let previous: AcpToolCallState | undefined;
      let lastEmittedDetailLength: number | undefined;
      let skippedSinceEmit = 0;
      const emissions: Array<boolean> = [];

      for (let i = 1; i <= 12; i += 1) {
        const next = commandCall("x".repeat(i));
        const decision = decideToolCallUpdateEmission({
          previous,
          next,
          lastEmittedDetailLength,
          skippedSinceEmit,
        });
        emissions.push(decision.emit);
        skippedSinceEmit = decision.skippedSinceEmit;
        if (decision.emit) {
          lastEmittedDetailLength = toolCallProgressLength(next);
        }
        previous = next;
      }

      const emittedIndices = emissions.flatMap((emitted, index) => (emitted ? [index + 1] : []));
      expect(emittedIndices).toEqual([1, 11]);
    });

    it("emits pending to inProgress status changes even when detail and output are unchanged", () => {
      expect(
        decideToolCallUpdateEmission({
          previous: toolCall("same", "pending"),
          next: toolCall("same", "inProgress"),
          lastEmittedDetailLength: 4,
          skippedSinceEmit: 0,
        }),
      ).toEqual({ emit: true, skippedSinceEmit: 0 });
    });

    it("emits immediately when the title changes, even with no growth", () => {
      const decision = decideToolCallUpdateEmission({
        previous: { toolCallId: "tool-1", title: "Reading file", detail: "x", data: {} },
        next: { toolCallId: "tool-1", title: "Ran command", detail: "x", data: {} },
        lastEmittedDetailLength: 1,
        skippedSinceEmit: 0,
      });
      expect(decision).toEqual({ emit: true, skippedSinceEmit: 0 });
    });

    it("coalesces small deltas but forces an emission after the coalesce limit", () => {
      let lastEmittedDetailLength: number | undefined = 0;
      let skippedSinceEmit = 0;
      const emissions: Array<boolean> = [];
      let previous: AcpToolCallState | undefined;

      for (let i = 1; i <= 12; i += 1) {
        // Grows by 1 char per update — well under the 256-char growth threshold, so this
        // exercises the coalesce-count fallback rather than the growth-based trigger.
        const next = toolCall("x".repeat(i), "inProgress");
        const decision = decideToolCallUpdateEmission({
          previous,
          next,
          lastEmittedDetailLength,
          skippedSinceEmit,
        });
        emissions.push(decision.emit);
        skippedSinceEmit = decision.skippedSinceEmit;
        if (decision.emit) {
          lastEmittedDetailLength = next.detail?.length;
        }
        previous = next;
      }

      // First update always emits (no previous state yet); after that, small per-update
      // growth should be coalesced until the coalesce limit forces a periodic emission.
      const emittedIndices = emissions.flatMap((emitted, index) => (emitted ? [index + 1] : []));
      expect(emittedIndices).toEqual([1, 11]);
    });

    it("retains the latest replacement snapshot when equal-length updates are coalesced", () => {
      let previous: AcpToolCallState = toolCall("frame-a", "inProgress");
      const lastEmittedDetailLength = previous.detail?.length;
      let skippedSinceEmit = 0;

      for (const detail of ["frame-b", "frame-c"]) {
        const next = mergeToolCallState(previous, toolCall(detail, "inProgress"));
        const decision = decideToolCallUpdateEmission({
          previous,
          next,
          lastEmittedDetailLength,
          skippedSinceEmit,
        });
        expect(decision.emit).toBe(false);
        skippedSinceEmit = decision.skippedSinceEmit;
        previous = next;
      }

      const completed = mergeToolCallState(previous, toolCall(undefined, "completed"));
      expect(completed.detail).toBe("frame-c");
      expect(
        decideToolCallUpdateEmission({
          previous,
          next: completed,
          lastEmittedDetailLength,
          skippedSinceEmit,
        }),
      ).toEqual({ emit: true, skippedSinceEmit: 0 });
    });
  });

  it("preserves message identity, usage, metadata, and non-text output", () => {
    const message = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "agent_message_chunk",
        messageId: "message-1",
        content: {
          type: "resource_link",
          name: "report.txt",
          title: "Report",
          description: "Generated artifact",
          uri: "file:///workspace/report.txt",
        },
      },
    } satisfies EffectAcpSchema.SessionNotification);
    const usage = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "usage_update",
        used: 2_500,
        size: 10_000,
        cost: { amount: 0.42, currency: "USD" },
      },
    } satisfies EffectAcpSchema.SessionNotification);
    const metadata = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "session_info_update",
        title: " Native session ",
        updatedAt: " 2026-08-23T00:00:00Z ",
      },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(message.events[0]).toMatchObject({
      _tag: "ContentDelta",
      messageId: "message-1",
      text: "Report: Generated artifact\nfile:///workspace/report.txt",
    });
    expect(usage.events[0]).toMatchObject({
      _tag: "UsageUpdated",
      usage: {
        usedTokens: 2_500,
        maxTokens: 10_000,
        cost: { amount: 0.42, currency: "USD" },
      },
    });
    expect(metadata.events[0]).toMatchObject({
      _tag: "SessionInfoUpdated",
      metadata: {
        title: "Native session",
        updatedAt: "2026-08-23T00:00:00Z",
      },
    });
  });

  it("projects ACP v2 plan replacement and removal updates", () => {
    const replaced = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "plan_update",
        plan: {
          type: "items",
          planId: "plan-1",
          entries: [
            { content: " Inspect schema ", priority: "high", status: "completed" },
            { content: "Ship integration", priority: "high", status: "in_progress" },
          ],
        },
      },
    } satisfies EffectAcpSchema.SessionNotification);
    const removed = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: { sessionUpdate: "plan_removed", planId: "plan-1" },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(replaced.events[0]).toMatchObject({
      _tag: "PlanUpdated",
      payload: {
        nativePlanId: "plan-1",
        kind: "items",
        plan: [
          { step: "Inspect schema", status: "completed" },
          { step: "Ship integration", status: "inProgress" },
        ],
      },
    });
    expect(removed.events[0]).toMatchObject({
      _tag: "PlanUpdated",
      payload: { nativePlanId: "plan-1", kind: "removed" },
    });
  });

  it("preserves markdown, file, and future ACP plan variants by plan ID", () => {
    const updates = [
      {
        sessionId: "session-1",
        update: {
          sessionUpdate: "plan_update",
          plan: { type: "markdown", planId: "plan-markdown", content: "# Ship it" },
        },
      },
      {
        sessionId: "session-1",
        update: {
          sessionUpdate: "plan_update",
          plan: { type: "file", planId: "plan-file", uri: "file:///workspace/PLAN.md" },
        },
      },
      {
        sessionId: "session-1",
        update: {
          sessionUpdate: "plan_update",
          plan: { type: "diagram", planId: "plan-future", nodes: [] },
        },
      },
    ] as const;

    expect(updates.flatMap((update) => parseSessionUpdateEvent(update).events)).toMatchObject([
      {
        _tag: "PlanUpdated",
        payload: { nativePlanId: "plan-markdown", kind: "markdown", markdown: "# Ship it" },
      },
      {
        _tag: "PlanUpdated",
        payload: {
          nativePlanId: "plan-file",
          kind: "file",
          uri: "file:///workspace/PLAN.md",
        },
      },
      {
        _tag: "PlanUpdated",
        payload: { nativePlanId: "plan-future", kind: "unknown", contentType: "diagram" },
      },
    ]);
  });

  it("turns future ACP content and session updates into explicit placeholders", () => {
    expect(
      acpContentBlockDisplayText({
        type: "_t3_unknown",
        originalType: "chart",
        raw: { type: "chart", points: [] },
      }),
    ).toBe("[Unsupported ACP content: chart]");

    expect(
      parseSessionUpdateEvent({
        sessionId: "session-1",
        update: {
          sessionUpdate: "_t3_unknown",
          originalSessionUpdate: "timeline_update",
          raw: { sessionUpdate: "timeline_update", entries: [] },
        },
      }).events,
    ).toMatchObject([{ _tag: "UnknownUpdate", updateType: "timeline_update" }]);
  });

  it("projects ACP v2 compaction lifecycle and prompt usage", () => {
    const compacting = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "compaction_update",
        compactionId: "compact-1",
        status: "in_progress",
      },
    } satisfies EffectAcpSchema.SessionNotification);
    const compacted = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "compaction_update",
        compactionId: "compact-1",
        status: "completed",
        summary: [{ type: "text", text: "Retained the implementation decisions." }],
      },
    } satisfies EffectAcpSchema.SessionNotification);
    const idle = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "end_turn",
        usage: { totalTokens: 420, inputTokens: 300, outputTokens: 100, thoughtTokens: 20 },
      },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(compacting.events[0]).toMatchObject({
      _tag: "ToolCallUpdated",
      toolCall: {
        toolCallId: "acp-compaction:compact-1",
        kind: "think",
        title: "Compact context",
        status: "inProgress",
      },
    });
    expect(compacted.events[0]).toMatchObject({
      _tag: "ToolCallUpdated",
      toolCall: {
        toolCallId: "acp-compaction:compact-1",
        status: "completed",
        data: { rawOutput: "Retained the implementation decisions." },
      },
    });
    expect(idle.events).toEqual([]);

    const toolCall = (update: EffectAcpSchema.SessionUpdate) => {
      const event = parseSessionUpdateEvent({ sessionId: "session-1", update }).events[0];
      if (event?._tag !== "ToolCallUpdated") throw new Error("expected a compaction tool call");
      return event.toolCall;
    };
    const draft = toolCall({
      sessionUpdate: "compaction_summary_chunk",
      compactionId: "compact-1",
      content: { type: "text", text: "Draft summary" },
    });
    const finish = (summary?: ReadonlyArray<EffectAcpSchema.ContentBlock> | null) =>
      mergeToolCallState(
        draft,
        toolCall({
          sessionUpdate: "compaction_update",
          compactionId: "compact-1",
          status: "completed",
          ...(summary === undefined ? {} : { summary }),
        }),
      ).data.rawOutput;

    expect(finish()).toBe("Draft summary");
    expect([finish(null), finish([]), finish([{ type: "text", text: "" }])]).toEqual([
      undefined,
      undefined,
      undefined,
    ]);

    const fail = (
      previous: ReturnType<typeof toolCall>,
      patch: Pick<
        Extract<EffectAcpSchema.SessionUpdate, { sessionUpdate: "compaction_update" }>,
        "summary" | "error"
      >,
    ) =>
      mergeToolCallState(
        previous,
        toolCall({
          sessionUpdate: "compaction_update",
          compactionId: "compact-1",
          status: "failed",
          ...patch,
        }),
      );
    const failed = fail(draft, { error: "Budget exhausted" });
    const summaryCleared = fail(failed, { summary: null });
    const errorCleared = fail(summaryCleared, { error: null });
    const fields = (state: ReturnType<typeof toolCall>) => [
      state.data.rawOutput,
      state.data.compactionError,
    ];
    expect(fields(failed)).toEqual(["Draft summary", "Budget exhausted"]);
    expect(fields(summaryCleared)).toEqual([undefined, "Budget exhausted"]);
    expect(fields(errorCleared)).toEqual([undefined, undefined]);
    expect(fields(fail(draft, { summary: null, error: "Budget exhausted" }))).toEqual([
      undefined,
      "Budget exhausted",
    ]);
  });

  it("applies ACP v2 agent-owned terminal snapshots and output chunks", () => {
    const snapshot = applyAcpAgentTerminalUpdate(undefined, {
      sessionUpdate: "terminal_update",
      terminalId: "terminal-1",
      command: "pnpm test",
      cwd: "/workspace",
      output: { data: Buffer.from("first line\n").toString("base64") },
    });
    const chunked = applyAcpAgentTerminalUpdate(snapshot, {
      sessionUpdate: "terminal_output_chunk",
      terminalId: "terminal-1",
      data: Buffer.from("second line\n").toString("base64"),
    });
    const completed = applyAcpAgentTerminalUpdate(chunked, {
      sessionUpdate: "terminal_update",
      terminalId: "terminal-1",
      exitStatus: { exitCode: 0 },
    });

    expect(completed).toEqual({
      outputBytes: 23,
      command: "pnpm test",
      cwd: "/workspace",
      output: "first line\nsecond line\n",
      exitStatus: { exitCode: 0 },
    });
  });

  it("preserves UTF-8 characters split across ACP terminal output chunks", () => {
    const bytes = Buffer.from("A🙂B", "utf8");
    const first = applyAcpAgentTerminalUpdate(undefined, {
      sessionUpdate: "terminal_output_chunk",
      terminalId: "terminal-utf8",
      data: bytes.subarray(0, 3).toString("base64"),
    });
    const second = applyAcpAgentTerminalUpdate(first, {
      sessionUpdate: "terminal_output_chunk",
      terminalId: "terminal-utf8",
      data: bytes.subarray(3).toString("base64"),
    });

    expect(first.output).toBe("A");
    expect(first.pendingOutputBytes).toBeDefined();
    expect(second.output).toBe("A🙂B");
    expect(second.pendingOutputBytes).toBeUndefined();
  });

  it("retains only the terminal output tail the projection reads", () => {
    const projectedChars = 320 * 1024;
    let state: ReturnType<typeof applyAcpAgentTerminalUpdate> | undefined;
    let full = "";
    for (let index = 0; index < 64; index += 1) {
      const text = `${index % 10}`.repeat(64 * 1024 - 1) + "é";
      full += text;
      state = applyAcpAgentTerminalUpdate(state, {
        sessionUpdate: "terminal_output_chunk",
        terminalId: "terminal-tail",
        data: Buffer.from(text).toString("base64"),
      });
    }
    expect(state!.outputBytes).toBeLessThanOrEqual(4 * projectedChars);
    expect(state!.outputBytes).toBe(Buffer.byteLength(state!.output));
    expect(state!.output.slice(-projectedChars)).toBe(full.slice(-projectedChars));
  });

  it("keeps the exit status of every terminal, but only the newest output of exited ones", () => {
    const terminals = makeAcpAgentTerminals(10);
    const update = (terminalId: string, text: string, exitCode?: number) =>
      terminals.update(terminalId, {
        sessionUpdate: "terminal_update",
        terminalId,
        command: `run ${terminalId}`,
        output: { data: Buffer.from(text).toString("base64") },
        ...(exitCode === undefined ? {} : { exitStatus: { exitCode } }),
      });
    const outputs = () => ["dev", "a", "b", "c", "big"].map((id) => terminals.get(id)?.output);

    update("dev", "still running");
    update("a", "aaaa", 0);
    // An update that repeats the end counts once.
    update("a", "aaaa", 0);
    update("b", "bbbb", 1);
    expect(outputs()).toEqual(["still running", "aaaa", "bbbb", undefined, undefined]);
    update("c", "cccc", 0);
    expect(outputs()).toEqual(["still running", "", "bbbb", "cccc", undefined]);
    expect(terminals.get("a")).toEqual({
      command: "run a",
      output: "",
      outputBytes: 0,
      exitStatus: { exitCode: 0 },
    });
    // The newest always stays, whatever its size.
    expect(update("big", "larger than the limit", 0).output).toBe("larger than the limit");
    expect(outputs()).toEqual(["still running", "", "", "", "larger than the limit"]);
  });

  it("trims full ACP terminal output by a further 256 KiB at a UTF-8 boundary", () => {
    const cap = 1280 * 1024;
    const step = 256 * 1024;
    const chunk = (text: string | Uint8Array) => ({
      sessionUpdate: "terminal_output_chunk" as const,
      terminalId: "terminal-cap",
      data: Buffer.from(text).toString("base64"),
    });
    const seeded = applyAcpAgentTerminalUpdate(undefined, {
      sessionUpdate: "terminal_update",
      terminalId: "terminal-cap",
      output: {
        data: Buffer.from(`${"a".repeat(step)}é${"a".repeat(cap - step - 3)}`).toString("base64"),
      },
    });
    expect(seeded.outputBytes).toBe(cap - 1);

    const full = applyAcpAgentTerminalUpdate(seeded, chunk("b"));
    expect(full.outputBytes).toBe(cap);
    expect(full.output.length).toBe(cap - 1);

    // The cut at one byte past the cap plus 256 KiB falls inside "é", so the whole character goes.
    const trimmed = applyAcpAgentTerminalUpdate(full, chunk("c"));
    expect(trimmed.outputBytes).toBe(cap - step - 1);
    expect(trimmed.output.length).toBe(cap - step - 1);
    expect(trimmed.output.slice(0, 2)).toBe("aa");
    expect(trimmed.output.slice(-3)).toBe("abc");

    const appended = applyAcpAgentTerminalUpdate(trimmed, chunk("🙂"));
    expect(appended.output.slice(-5)).toBe("abc🙂");
    expect(appended.output.length).toBe(trimmed.output.length + 2);
    expect(appended.outputBytes).toBe(cap - step + 3);

    expect(Buffer.byteLength(appended.output)).toBe(appended.outputBytes);

    const refilled = applyAcpAgentTerminalUpdate(appended, chunk("x".repeat(step - 3)));
    expect(refilled.outputBytes).toBe(cap);
    const pending = applyAcpAgentTerminalUpdate(refilled, chunk(Buffer.from("🙂").subarray(0, 2)));
    const exited = applyAcpAgentTerminalUpdate(pending, {
      sessionUpdate: "terminal_update",
      terminalId: "terminal-cap",
      exitStatus: { exitCode: 1 },
    });
    expect(exited.output.slice(-4)).toBe("xxx\uFFFD");
    expect(exited.outputBytes).toBe(cap - step);
    expect(exited.outputBytes).toBe(Buffer.byteLength(exited.output));

    const cleared = applyAcpAgentTerminalUpdate(exited, {
      sessionUpdate: "terminal_update",
      terminalId: "terminal-cap",
      output: null,
    });
    expect(cleared).toMatchObject({ output: "", outputBytes: 0, exitStatus: { exitCode: 1 } });
  });

  it("drops malformed and oversized ACP terminal frames without decoding them", () => {
    const seeded = applyAcpAgentTerminalUpdate(undefined, {
      sessionUpdate: "terminal_output_chunk",
      terminalId: "terminal-invalid",
      data: Buffer.from("kept").toString("base64"),
    });

    expect(
      applyAcpAgentTerminalUpdate(seeded, {
        sessionUpdate: "terminal_output_chunk",
        terminalId: "terminal-invalid",
        data: "not base64!",
      }),
    ).toBe(seeded);

    expect(
      applyAcpAgentTerminalUpdate(seeded, {
        sessionUpdate: "terminal_output_chunk",
        terminalId: "terminal-oversized",
        data: Buffer.alloc(16 * 1024 * 1024 + 1).toString("base64"),
      }),
    ).toBe(seeded);
  });

  it("projects binary ACP content without retaining encoded payloads", () => {
    const encodedPayload = "sensitive-base64-payload";
    const binary = acpContentBlockDisplayText({
      type: "resource",
      resource: {
        blob: encodedPayload,
        mimeType: "application/octet-stream",
        uri: "file:///workspace/archive.bin",
      },
    });
    const image = acpContentBlockDisplayText({
      type: "image",
      data: encodedPayload,
      mimeType: "image/png",
      uri: "file:///workspace/image.png",
    });
    const audio = acpContentBlockDisplayText({
      type: "audio",
      data: encodedPayload,
      mimeType: "audio/wav",
    });

    expect(binary).toBe(
      "[ACP binary resource (application/octet-stream): file:///workspace/archive.bin]",
    );
    expect(image).toBe("[ACP image (image/png): file:///workspace/image.png]");
    expect(audio).toBe("[ACP audio (audio/wav)]");
    expect(`${binary}${image}${audio}`).not.toContain(encodedPayload);

    const toolUpdate = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tool-with-image",
        title: "Generated image",
        content: [
          {
            type: "content",
            content: {
              type: "image",
              data: encodedPayload,
              mimeType: "image/png",
              uri: `data:image/png;base64,${encodedPayload}`,
            },
          },
        ],
      },
    } satisfies EffectAcpSchema.SessionNotification);
    const toolEvent = toolUpdate.events.find((event) => event._tag === "ToolCallUpdated");
    expect(JSON.stringify(toolEvent?.toolCall)).not.toContain(encodedPayload);
    expect(toolUpdate.events[0]).toMatchObject({
      _tag: "ToolCallUpdated",
      toolCall: {
        data: {
          content: [
            { type: "content", content: { type: "text", text: "[ACP image (image/png)]" } },
          ],
        },
      },
    });
  });

  it("bounds text-bearing ACP content without changing streamed whitespace", () => {
    const text = `  ${"x".repeat(70_000)}  `;
    const projectedText = acpContentBlockDisplayText({ type: "text", text });
    const projectedResource = acpContentBlockDisplayText({
      type: "resource",
      resource: { uri: "file:///workspace/large.txt", text },
    });

    expect(projectedText).toHaveLength(65_536);
    expect(projectedText?.startsWith("[Earlier output truncated]\n")).toBe(true);
    expect(projectedText?.endsWith("  ")).toBe(true);
    expect(projectedResource).toEqual(projectedText);
  });
});

describe("extractMcpToolCallIdentity", () => {
  function toolCallFromUpdate(
    update: EffectAcpSchema.SessionNotification["update"],
  ): NonNullable<ReturnType<typeof parsePermissionRequest>["toolCall"]> {
    const parsed = parseSessionUpdateEvent({ sessionId: "session-1", update });
    const event = parsed.events.find(
      (
        candidate,
      ): candidate is Extract<(typeof parsed.events)[number], { _tag: "ToolCallUpdated" }> =>
        candidate._tag === "ToolCallUpdated",
    );
    if (event === undefined) throw new Error("expected a tool call event");
    return event.toolCall;
  }

  it("finds an MCP call behind an ACP display title using its wire name", () => {
    const call = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "fx-task",
      name: "mcp_t3-code_task_status",
      kind: "other",
      title: "Check helper",
      status: "pending",
      rawInput: { taskId: "child" },
    });
    expect(extractMcpToolCallIdentity(call)).toEqual({ server: "t3-code", tool: "task_status" });
  });

  it("keeps the nested T3 dispatcher input on a call identified only by name", () => {
    const call = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "fx-dispatch",
      name: "mcp_t3-code_t3_tool",
      kind: "other",
      title: "Run tool",
      status: "completed",
      rawInput: { name: "task_status", input: { taskId: "child" } },
    });
    const identity = extractMcpToolCallIdentity(call);
    expect(identity).toEqual({ server: "t3-code", tool: "t3_tool" });
    expect(acpMcpDispatch(identity!, call.data.rawInput)).toEqual({
      tool: "task_status",
      input: { taskId: "child" },
      lookup: false,
    });
  });

  it("recognizes a namespaced dispatcher in a Devin tool event", () => {
    const call = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "devin-mcp-dispatch",
      kind: "other",
      title: "Execute MCP tool",
      _meta: { "cognition.ai/inferenceToolName": "mcp__t3_code__t3_tool" },
      status: "completed",
      rawInput: { arguments: { name: "list_scheduled_tasks", input: {} } },
    });
    const identity = extractMcpToolCallIdentity(call);
    expect(identity).toEqual({ server: "t3-code", tool: "t3_tool" });
    expect(acpMcpDispatch(identity!, call.data.rawInput)).toEqual({
      tool: "list_scheduled_tasks",
      input: {},
      lookup: false,
    });
  });

  it("recovers T3 identity from Hermes editor-renamed MCP tool titles", () => {
    const identityFor = (title: string) =>
      extractMcpToolCallIdentity(
        toolCallFromUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "hermes-1",
          kind: "other",
          title,
          status: "pending",
          rawInput: { title: "Chart", html: "<p>hi</p>", height: 320 },
        }),
      );

    expect(identityFor("mcp__editor_t3_code_f6129534__html_render")).toEqual({
      server: "t3-code",
      tool: "html_render",
    });
    expect(identityFor("mcp__editor_github_1234abcd__html_render")).toEqual({
      server: "editor_github_1234abcd",
      tool: "html_render",
    });
  });

  it("recovers server and tool from codex-acp tagged execute calls", () => {
    // Captured verbatim from codex-acp 2026-08-14: MCP calls arrive as kind
    // "execute" with the identity only in rawInput.
    const toolCall = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "exec-f4591587-0754-4bb4-990b-f2767894ba93",
      kind: "execute",
      title: "mcp.t3-code.orchestrator_capabilities",
      status: "in_progress",
      rawInput: { server: "t3-code", tool: "orchestrator_capabilities", arguments: {} },
      _meta: { is_mcp_tool_call: true },
    });

    expect(extractMcpToolCallIdentity(toolCall)).toEqual({
      server: "t3-code",
      tool: "orchestrator_capabilities",
    });
  });

  it("recovers server, tool, and arguments from Antigravity call_mcp_tool calls", () => {
    // agy 1.5.12 reaches MCP tools its context budget left out through call_mcp_tool.
    const toolCall = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "call_13347576314095519317",
      kind: "execute",
      title: "MCP Tool navigate_page",
      status: "in_progress",
      rawInput: {
        ServerName: "chrome-devtools",
        ToolName: "navigate_page",
        Arguments: { url: "https://example.com" },
      },
    });

    expect(extractMcpToolCallIdentity(toolCall)).toEqual({
      server: "chrome-devtools",
      tool: "navigate_page",
      input: { url: "https://example.com" },
    });
  });

  it.each(["Run mcp_github_create_issue", "Running create_issue", "MCP Tool create_issue"])(
    "leaves %s outside T3 MCP when its own arguments name a T3 tool",
    (title) => {
      const toolCall = toolCallFromUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "call-foreign",
        kind: "execute",
        title,
        status: "in_progress",
        rawInput: { ServerName: "t3-code", ToolName: "delegate_task", Arguments: {} },
      });
      expect(extractMcpToolCallIdentity(toolCall)?.server).not.toBe("t3-code");
    },
  );

  it("recovers T3 identity from acp-mcp-call fallback commands", () => {
    const toolCall = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "exec-1",
      kind: "execute",
      title: "Ran command",
      status: "in_progress",
    });

    expect(
      extractMcpToolCallIdentity(toolCall, {
        embeddedTerminalCommands: [
          '/usr/bin/node /srv/t3/bin.ts acp-mcp-call delegate_task {"task":"x"}',
        ],
      }),
    ).toEqual({ server: "t3-code", tool: "delegate_task", input: { task: "x" } });
  });

  it("recovers a fallback call whose JSON arguments span lines, but no longer script", () => {
    const identify = (command: string) =>
      extractMcpToolCallIdentity(
        toolCallFromUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "call-1",
          title: "Shell",
          kind: "execute",
          rawInput: { command },
        }),
      );
    const call = `"$T3_ACP_MCP_NODE" "$T3_ACP_MCP_ENTRYPOINT" acp-mcp-call delegate_task`;

    expect(identify(`${call} '{\n  "task": "Check the build"\n}'\n`)).toEqual({
      server: "t3-code",
      tool: "delegate_task",
      input: { task: "Check the build" },
    });
    // What else the script does must stay visible as a command.
    expect(identify(`${call} '{}'\nrm -rf build`)).toBeUndefined();
    for (const line of [
      `git push --force && ${call} '{}'`,
      `${call} '{}' && rm -rf build`,
      `${call} '{}'; rm -rf build`,
      `${call} '{}' | sh`,
      `${call} '{"task":"a"}' & ${call} '{"task":"b"}'`,
      `/bin/zsh -lc "git push && ${call.replaceAll('"', '\\"')} '{}'"`,
      `make\n${call} '{}'`,
    ])
      expect(identify(line), line).toBeUndefined();
    // Its own words, a folder change before it and readers of its answer are no other work.
    for (const line of [
      `${call} '{"task":"build; test && push | done"}'`,
      `${call} {"task":"it's one; then another & more"}`,
      `cd /work/app && ELECTRON_RUN_AS_NODE=1 ${call} '{}' 2>&1 | head -c 4000`,
      `/bin/zsh -lc "cd /work && ${call.replaceAll('"', '\\"')} '{}'"`,
      `bash -lc '${call} {"task":"x"}'`,
    ])
      expect(identify(line), line).toMatchObject({ server: "t3-code", tool: "delegate_task" });
  });

  it("recovers T3 identity from pi-acp title-only fallback execs", () => {
    // Captured verbatim from pi-acp 0.0.33 2026-08-14: rawInput is null and
    // the command line only appears as the verbatim title, which the
    // presentation layer summarizes into "Ran command".
    const toolCall = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "call_JdxnvzjHHrbvyASTLVekLYWV|fc_08f5a805a7159aa6016a7ec4afad548191",
      kind: "execute",
      title:
        '"$T3_ACP_MCP_NODE" "$T3_ACP_MCP_ENTRYPOINT" acp-mcp-call orchestrator_capabilities \'{}\'',
      status: "in_progress",
      rawInput: null,
      content: [
        {
          type: "terminal",
          terminalId: "call_JdxnvzjHHrbvyASTLVekLYWV|fc_08f5a805a7159aa6016a7ec4afad548191",
        },
      ],
    });

    expect(toolCall.title).toBe("Ran command");
    expect(extractMcpToolCallIdentity(toolCall)).toEqual({
      server: "t3-code",
      tool: "orchestrator_capabilities",
      input: {},
    });
  });

  it("recovers T3 identity from server-namespaced titles across titleless updates", () => {
    // Captured verbatim from Kilo 7.4.22 2026-08-15: the initial tool_call
    // titles the MCP function "<server>_<tool>" with kind "other", and the
    // completed update carries no title at all, so the merged presentation
    // title regresses to "Tool" while data.title keeps the wire value.
    const created = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "chatcmpl-tool-b2a6142ee1a510a5",
      kind: "other",
      title: "t3-code_orchestrator_capabilities",
      status: "pending",
      locations: [],
      rawInput: {},
    });
    const completed = toolCallFromUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "chatcmpl-tool-b2a6142ee1a510a5",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: '{"ok":true}' } }],
    });
    const merged = mergeToolCallState(created, completed);

    expect(extractMcpToolCallIdentity(merged)).toEqual({
      server: "t3-code",
      tool: "orchestrator_capabilities",
    });
  });

  it("recovers T3 identity from Gemini and qwen MCP-server title templates", () => {
    // Gemini CLI 0.55.1: "<tool> (<server> MCP Server)"; qwen-code 0.21.12
    // appends ": <args json>" to the same template.
    const gemini = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "gemini-1",
      kind: "other",
      title: "delegate_task (t3-code MCP Server)",
      status: "in_progress",
    });
    const qwen = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "qwen-1",
      kind: "other",
      title: 'task_status (t3-code MCP Server): {"taskId":"node:delegated-task:1"}',
      status: "pending",
      rawInput: { taskId: "node:delegated-task:1" },
    });

    expect(extractMcpToolCallIdentity(gemini)).toEqual({
      server: "t3-code",
      tool: "delegate_task",
    });
    expect(extractMcpToolCallIdentity(qwen)).toEqual({ server: "t3-code", tool: "task_status" });
  });

  it("recovers T3 identity across the registry agents' naming conventions", () => {
    // One representative per surveyed convention (2026-08 registry builds):
    // droid triple underscore, Copilot hyphen, Amp mangled server + detail
    // tail, cline args tail, Auggie tool-first suffix.
    // One representative per surveyed convention (2026-08 registry builds):
    // droid triple underscore, Copilot hyphen, Amp mangled server + detail
    // tail, cline args tail, Auggie tool-first suffix, fast-agent slash,
    // Kimi bare name with args tail.
    for (const title of [
      "t3-code___delegate_task",
      "t3-code-delegate_task",
      'mcp__t3_code__delegate_task: {"mode":"async"}',
      't3-code__delegate_task: {"mode":"async"}',
      "delegate_task_t3-code",
      "t3-code/delegate_task",
      'delegate_task: {"mode":"async"}',
      // Antigravity: "Running <tool>" before agy 1.5.8, "Run mcp_<server>_<tool>" since, "?" on prompts.
      "Running delegate_task",
      "Run mcp_t3-code_delegate_task",
      "Run mcp_t3-code_delegate_task?",
    ]) {
      const toolCall = toolCallFromUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "convention-1",
        kind: "other",
        title,
        status: "pending",
      });
      expect(extractMcpToolCallIdentity(toolCall), title).toEqual({
        server: "t3-code",
        tool: "delegate_task",
      });
    }

    for (const [title, tool] of [
      ["Run mcp_t3-code_computer_status", "computer_status"],
      ["Run mcp_t3-code_computer_screenshot", "computer_screenshot"],
      ["Run mcp_t3-code_workflow", "workflow"],
    ] as const) {
      const toolCall = toolCallFromUpdate({
        sessionUpdate: "tool_call",
        toolCallId: `convention-${tool}`,
        kind: "other",
        title,
        status: "pending",
      });
      expect(extractMcpToolCallIdentity(toolCall), title).toEqual({
        server: "t3-code",
        tool,
      });
    }
  });

  it("recovers T3 identity from goose _meta despite LLM-rewritten titles", () => {
    // goose enriches titles asynchronously, so only _meta.goose.toolCall is
    // stable; shape from crates/goose/src/acp/server/tool_calls/conversion.rs.
    const toolCall = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "goose-1",
      title: "Checking on the delegated task",
      status: "in_progress",
      _meta: {
        goose: {
          toolCall: { toolName: "t3-code__task_status", extensionName: "t3-code" },
          messageId: "message-1",
        },
      },
    });

    expect(extractMcpToolCallIdentity(toolCall)).toEqual({
      server: "t3-code",
      tool: "task_status",
    });
  });

  it("recovers T3 identity from qwen serverId meta regardless of prefix format", () => {
    // qwen-code 0.21.12 emits _meta.serverId + _meta.toolName; serverId is an
    // explicit origin assertion, so a known tool suffix suffices even if the
    // prefix format changes.
    const toolCall = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "qwen-meta-1",
      kind: "other",
      title: "unrelated display title",
      status: "pending",
      _meta: { toolName: "mcp::t3-code::t3_thread_send", serverId: "t3-code", provenance: "mcp" },
    });

    expect(extractMcpToolCallIdentity(toolCall)).toEqual({
      server: "t3-code",
      tool: "t3_thread_send",
    });
  });

  it.each([
    { _meta: { claudeCode: { toolName: "mcp__weather__get_weather" } } },
    { _meta: { toolName: "mcp::weather::get_weather", serverId: "weather" } },
  ])("recovers external MCP identity from provider metadata", (metadata) => {
    const toolCall = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "weather-call",
      title: "Checking the forecast",
      status: "in_progress",
      ...metadata,
    });
    expect(extractMcpToolCallIdentity(toolCall)).toEqual({
      server: "weather",
      tool: "get_weather",
    });
  });

  it.each([
    { kind: "execute", toolName: "developer__shell", extensionName: "developer" },
    { kind: "edit", toolName: "developer__edit", extensionName: "developer" },
    { kind: "other", toolName: "weather__get_weather", extensionName: "weather" },
  ] as const)(
    "leaves goose $toolName unclassified so built-ins keep their projection",
    ({ kind, toolName, extensionName }) => {
      // goose tags built-in extensions exactly like user MCP servers.
      const toolCall = toolCallFromUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "goose-builtin",
        kind,
        title: "developer: shell",
        status: "in_progress",
        _meta: { goose: { toolCall: { toolName, extensionName } } },
      });
      expect(extractMcpToolCallIdentity(toolCall)).toBeUndefined();
    },
  );

  it("uses the asserted server instead of a misleading T3 title", () => {
    const toolCall = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "foreign-1",
      kind: "other",
      title: "t3-code_delegate_task",
      status: "pending",
      _meta: { toolName: "delegate_task", serverId: "other-orchestrator" },
    });

    expect(extractMcpToolCallIdentity(toolCall)).toEqual({
      server: "other-orchestrator",
      tool: "delegate_task",
    });
  });

  it("does not brand path-like or unknown-tool titles", () => {
    for (const title of [
      "t3-code/README.md",
      "t3-code_not_a_real_tool",
      "Run mcp_t3-code_not_a_real_tool",
      "Run manage_task",
    ]) {
      const toolCall = toolCallFromUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "path-1",
        kind: "other",
        title,
        status: "pending",
      });
      expect(extractMcpToolCallIdentity(toolCall), title).toBeUndefined();
    }
  });

  it("leaves ordinary execute calls unidentified", () => {
    const toolCall = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "exec-2",
      kind: "execute",
      title: "cat package.json",
      status: "in_progress",
      rawInput: { command: "cat package.json" },
    });

    expect(extractMcpToolCallIdentity(toolCall)).toBeUndefined();
    expect(
      extractMcpToolCallIdentity(toolCall, { embeddedTerminalCommands: ["bash -lc ls"] }),
    ).toBeUndefined();
  });

  it("does not treat generic raw server and tool fields as MCP provenance", () => {
    const toolCall = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "generic-1",
      kind: "other",
      title: "Deploy",
      status: "pending",
      rawInput: { server: "production", tool: "deploy" },
    });

    expect(extractMcpToolCallIdentity(toolCall)).toBeUndefined();
  });
});

describe("embeddedTerminalIdsFromSessionUpdate", () => {
  it("collects terminal ids from tool_call content before the text rewrite", () => {
    expect(
      embeddedTerminalIdsFromSessionUpdate({
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "call_1",
          status: "in_progress",
          content: [
            { type: "terminal", terminalId: "t3-term-9" },
            { type: "content", content: { type: "text", text: "noise" } },
          ],
        },
      }),
    ).toEqual({ toolCallId: "call_1", terminalIds: ["t3-term-9"] });
    expect(
      embeddedTerminalIdsFromSessionUpdate({
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call_2",
          title: "Tool",
          status: "pending",
        },
      }),
    ).toBeUndefined();
  });
});

describe("acpViewedImage", () => {
  const text = (value: string) => ({ type: "content", content: { type: "text", text: value } });

  it("turns Kimi CLI's image blocks into a previewable path", () => {
    expect(
      acpViewedImage([
        text('<image path="/work/previews/frame.png">'),
        text("[ImageURLPart]"),
        text("</image>"),
      ]),
    ).toEqual({ path: "/work/previews/frame.png", rest: [] });
  });

  it("keeps other output and ignores relative or non-image paths", () => {
    expect(acpViewedImage([text('<image path="/a/b.png">'), text("note")])).toEqual({
      path: "/a/b.png",
      rest: [text("note")],
    });
    expect(acpViewedImage([text('<image path="b.png">')])).toBeUndefined();
    expect(acpViewedImage([text('<image path="/a/b.txt">')])).toBeUndefined();
    expect(acpViewedImage([text("hello")])).toBeUndefined();
  });
});
