import { isOverviewThreadId, OVERVIEW_OFFER_ACTION_TOOL } from "@t3tools/contracts";
import type { ProviderAdapterV2TurnInput } from "@t3tools/provider-core/server/ProviderAdapter";
import { isSlashCommand } from "@t3tools/provider-core/server/orchestrationInstructions";

import type { ClaudeAgentSdkQueryOptions } from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { OVERVIEW_STATUS_CONTEXT_KEY, overviewStatusUpdate } from "./statusText.ts";

const t3Tool = (name: string) => `mcp__t3-code__${name}`;

/** Overview can read and offer actions for the user to confirm. */
export const OVERVIEW_T3_MCP_TOOLS: ReadonlyArray<string> = [
  "t3_thread_read",
  "t3_thread_list",
  OVERVIEW_OFFER_ACTION_TOOL,
].map(t3Tool);

/**
 * Every tool on the agent MCP surface (McpHttpServer `layer`). The rest are
 * removed from Overview's context, so it neither sees nor pays for them.
 * overviewAgent.test.ts checks this against the registered toolkits.
 */
export const AGENT_SURFACE_T3_MCP_TOOLS: ReadonlyArray<string> = [
  "monitor_start",
  "monitor_stop",
  "monitor_list",
  "orchestrator_capabilities",
  "usage_limits",
  "delegate_task",
  "council",
  "task_status",
  "task_cancel",
  "team_board",
  "t3_workflow_stop",
  "schedule_task",
  "list_scheduled_tasks",
  "delete_scheduled_task",
  "scheduled_task_runs",
  "webhook_preview",
  "request_api_key",
  "list_api_keys",
  "prepare_api_key",
  "request_secret",
  "ask_user",
  "create_threads",
  "t3_thread_list",
  "t3_thread_read",
  "t3_thread_search",
  "t3_thread_update",
  "t3_thread_send",
  "t3_thread_wait",
  "t3_thread_interrupt",
  "t3_link_files",
  "t3_pending_request_list",
  "t3_pending_request_read",
  "t3_pending_request_respond",
  "t3_project_list",
  "device_list",
  "device_open",
  "device_screenshot",
  "device_close",
  OVERVIEW_OFFER_ACTION_TOOL,
].map(t3Tool);

export const OVERVIEW_SYSTEM_PROMPT = `You are Overview in SSHCode. Answer in plain words. Use the current digest and the previous question and answer when supplied. For facts from a chat, use t3_thread_read with fromEnd=true, limit=4, and a query with specific words when useful. Make at most three reads. Use t3_thread_list to find a chat missing from the digest. Cite exact numbers when the chat gives them and link to it as [title](t3-thread://v1/<id>). Distinguish estimates from measurements. Label general knowledge and say what you couldn't find. When the user wants a chat action, offer it with overview_offer_action. It runs only when the user confirms.`;

/** Overview's Claude session: its own short prompt, read and offer tools only, and none of the user's settings. */
export function overviewClaudeQueryOptions(
  options: ClaudeAgentSdkQueryOptions,
): ClaudeAgentSdkQueryOptions {
  return {
    ...options,
    tools: [],
    systemPrompt: OVERVIEW_SYSTEM_PROMPT,
    // No CLAUDE.md, hooks, plugins, skills or user MCP servers: they cost
    // time and tokens, and none of them is about the user's chats.
    settingSources: [],
    strictMcpConfig: true,
    skills: [],
    allowedTools: [...OVERVIEW_T3_MCP_TOOLS],
    disallowedTools: [
      ...(options.disallowedTools ?? []),
      ...AGENT_SURFACE_T3_MCP_TOOLS.filter((tool) => !OVERVIEW_T3_MCP_TOOLS.includes(tool)),
    ],
  };
}

/** The status goes ahead of the user's words; a slash command must stay first. */
export function overviewPromptText(
  turnInput: {
    readonly threadId: ProviderAdapterV2TurnInput["threadId"];
    readonly appContext?: ProviderAdapterV2TurnInput["appContext"];
    readonly message: Pick<ProviderAdapterV2TurnInput["message"], "text">;
  },
  previousStatus?: string,
): string {
  const text = turnInput.message.text;
  if (!isOverviewThreadId(turnInput.threadId) || isSlashCommand(text)) return text;
  const status = turnInput.appContext?.find((entry) => entry.key === OVERVIEW_STATUS_CONTEXT_KEY);
  return status === undefined
    ? text
    : `<sshcode_status>\n${overviewStatusUpdate(status.text, previousStatus)}\n</sshcode_status>\n\n${text}`;
}
