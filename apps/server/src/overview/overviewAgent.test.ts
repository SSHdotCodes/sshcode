import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId, ThreadId } from "@t3tools/contracts";

import { DeviceToolkit } from "../mcp/toolkits/device/tools.ts";
import { OrchestratorToolkit } from "../mcp/toolkits/orchestrator/tools.ts";
import { ProjectListToolkit } from "../mcp/toolkits/project/tools.ts";
import { PendingRequestToolkit, ThreadSearchToolkit } from "../mcp/toolkits/thread/tools.ts";
import * as ClaudeAdapterV2 from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import {
  AGENT_SURFACE_T3_MCP_TOOLS,
  OVERVIEW_SYSTEM_PROMPT,
  OVERVIEW_T3_MCP_TOOLS,
  overviewClaudeQueryOptions,
  overviewPromptText,
} from "./overviewAgent.ts";
import { OVERVIEW_STATUS_CONTEXT_KEY } from "./statusText.ts";

const message = (text: string) => ({ text });

describe("Overview agent", () => {
  it("knows every tool on the agent MCP surface", () => {
    // McpHttpServer's agent `layer` registers exactly these toolkits.
    const registered = [
      ...Object.values(OrchestratorToolkit.tools),
      ...Object.values(PendingRequestToolkit.tools),
      ...Object.values(ThreadSearchToolkit.tools),
      ...Object.values(ProjectListToolkit.tools),
      ...Object.values(DeviceToolkit.tools),
    ]
      .map((tool) => `mcp__t3-code__${tool.name}`)
      .sort();
    assert.deepEqual([...AGENT_SURFACE_T3_MCP_TOOLS].sort(), registered);
    assert.deepEqual(OVERVIEW_T3_MCP_TOOLS, [
      "mcp__t3-code__t3_thread_read",
      "mcp__t3-code__t3_thread_list",
      "mcp__t3-code__overview_offer_action",
    ]);
    for (const tool of OVERVIEW_T3_MCP_TOOLS) assert.include(registered, tool);
  });

  it("runs on its own prompt with read and offer tools only and none of the user's settings", () => {
    const base = ClaudeAdapterV2.makeClaudeQueryOptions({
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-haiku-5-5",
        options: [{ id: "effort", value: "high" }],
      },
      nativeThreadId: "native-overview",
      resume: false,
      cwd: "/scratch/overview",
      mcpServers: {
        "t3-code": { type: "http", url: "http://127.0.0.1/mcp", headers: {} },
      },
      allowedTools: [ClaudeAdapterV2.CLAUDE_T3_MCP_TOOL_WILDCARD],
      permissionMode: "bypassPermissions",
    });
    const options = overviewClaudeQueryOptions(base);

    assert.strictEqual(options.model, "claude-haiku-5-5");
    assert.strictEqual(options.effort, "high");
    assert.deepEqual(options.tools, []);
    assert.strictEqual(options.systemPrompt, OVERVIEW_SYSTEM_PROMPT);
    assert.deepEqual(options.settingSources, []);
    assert.isTrue(options.strictMcpConfig);
    assert.deepEqual(options.allowedTools, [...OVERVIEW_T3_MCP_TOOLS]);
    const disallowed = options.disallowedTools ?? [];
    assert.include(disallowed, "mcp__t3-code__delegate_task");
    assert.include(disallowed, "mcp__t3-code__t3_thread_send");
    for (const tool of OVERVIEW_T3_MCP_TOOLS) assert.notInclude(disallowed, tool);
    assert.lengthOf(
      options.disallowedTools ?? [],
      AGENT_SURFACE_T3_MCP_TOOLS.length - OVERVIEW_T3_MCP_TOOLS.length,
    );
  });

  it("asks for small, bounded chat reads and links specific findings", () => {
    assert.include(OVERVIEW_SYSTEM_PROMPT, "fromEnd=true");
    assert.include(OVERVIEW_SYSTEM_PROMPT, "limit=4");
    assert.include(OVERVIEW_SYSTEM_PROMPT, "at most three reads");
    assert.include(OVERVIEW_SYSTEM_PROMPT, "general knowledge");
    assert.include(OVERVIEW_SYSTEM_PROMPT, "only when the user confirms");
    assert.include(OVERVIEW_SYSTEM_PROMPT, "t3-thread://v1/<id>");
  });

  it("puts the live status ahead of an Overview question only", () => {
    const appContext = [{ key: OVERVIEW_STATUS_CONTEXT_KEY, text: "2 chats working." }];
    assert.strictEqual(
      overviewPromptText({
        threadId: ThreadId.make("overview-1"),
        appContext,
        message: message("What's going on?"),
      }),
      "<sshcode_status>\nFull snapshot (replaces earlier status):\n2 chats working.\n</sshcode_status>\n\nWhat's going on?",
    );
    assert.strictEqual(
      overviewPromptText({
        threadId: ThreadId.make("overview-1"),
        appContext,
        message: message("/compact"),
      }),
      "/compact",
    );
    // A path at the start is a question about it, no command.
    assert.include(
      overviewPromptText({
        threadId: ThreadId.make("overview-1"),
        appContext,
        message: message("/var/log/app.log keeps growing. Why?"),
      }),
      "2 chats working.",
    );
    assert.strictEqual(
      overviewPromptText({
        threadId: ThreadId.make("thread-1"),
        appContext,
        message: message("Hi"),
      }),
      "Hi",
    );
  });
});
