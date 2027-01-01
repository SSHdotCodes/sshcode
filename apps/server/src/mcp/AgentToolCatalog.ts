import { botThreadInfo, botToolVisible } from "../bots/botsRuntime.ts";
import { OVERVIEW_T3_MCP_TOOLS } from "../overview/overviewAgent.ts";
import { BotToolkit } from "./toolkits/bots/tools.ts";
import { XPostToolkit } from "./toolkits/xPost/tools.ts";
import { CardToolkit, cardsAreEager } from "./toolkits/cards/tools.ts";
import { DebugToolkit } from "./toolkits/debug/tools.ts";
import { WorkflowToolkit } from "./toolkits/workflows/tools.ts";
import { workflowsBetaEnabled } from "../workflows/workflowsBeta.ts";
import {
  currentAgentBehavior,
  modelPreferencesInUse,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import { ModelPreferencesToolkit } from "./toolkits/modelPreferences/tools.ts";
import { ModelRoutingExtensionToolkit } from "./toolkits/modelRoutingExtension/tools.ts";
import * as ModelRoutingHook from "../modelRouting/ModelRoutingHook.ts";
import { ProgressToolkit } from "./toolkits/progress/tools.ts";
import { ComputerToolkit } from "./toolkits/computer/tools.ts";
import {
  type AgentBehaviorLevels,
  AgentToolDescriptor,
  isOverviewThreadId,
  OVERVIEW_OFFER_ACTION_TOOL,
  type AgentToolPolicy,
  isAgentToolEnabled,
} from "@t3tools/contracts";
import { isSubagentOrchestrationTool } from "@t3tools/shared/chatControls";
import { T3_MCP_DISPATCH_TOOL } from "@t3tools/shared/t3McpToolPresentation";
import * as Context from "effect/Context";
import * as Option from "effect/Option";
import { Tool } from "effect/ai";

import type { McpInvocationScope } from "./McpInvocationContext.ts";
import {
  callerSupportsLinkFiles,
  callerUsesCompactCatalog,
  deferredMcpHarness,
  resolveMcpProviderInstance,
} from "./EagerAgentToolCatalog.ts";
import type * as ChatControls from "../sessionBoxes/chatControls.ts";
import { DeviceToolkit } from "./toolkits/device/tools.ts";
import { MergeTaskToolkit, OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import { PreviewToolkit } from "./toolkits/preview/tools.ts";
import { McpServerManagementToolkit } from "./toolkits/environment/tools.ts";
import { ProjectListToolkit } from "./toolkits/project/tools.ts";
import { PendingRequestToolkit, ThreadSearchToolkit } from "./toolkits/thread/tools.ts";
import { TEAM_BOARD_TOOL } from "../teamBoard/model.ts";
import type { ThreadId } from "@t3tools/contracts";
import { LINK_FILES_TOOL } from "../orchestration-v2/ThreadLinks.ts";

/**
 * The settings catalog is the agent surface: orchestration, pending
 * questions, read-only project listing, devices, and the browser. It is walked
 * from those toolkits. Latent application toolkits (worktrees, pull requests,
 * HTML, mutating project tools) stay off this list even though `layerAllTools`
 * can register them.
 */
const AGENT_TOOL_GROUPS = [
  ["orchestration", OrchestratorToolkit],
  ["orchestration", MergeTaskToolkit],
  ["orchestration", ThreadSearchToolkit],
  ["cards", CardToolkit],
  ["workflows", WorkflowToolkit],
  ["models", ModelPreferencesToolkit],
  ["progress", ProgressToolkit],
  ["web", XPostToolkit],
  ["debug", DebugToolkit],
  ["questions", PendingRequestToolkit],
  ["projects", ProjectListToolkit],
  ["tools", McpServerManagementToolkit],
  ["device", DeviceToolkit],
  ["browser", PreviewToolkit],
  ["computer", ComputerToolkit],
] as const;

/** The definitions advertised by the provider MCP surface, also used by tool-use evals. */
export const agentToolkits = AGENT_TOOL_GROUPS.map(([, toolkit]) => toolkit);

const GROUP_RANK = new Map<string, number>(
  AGENT_TOOL_GROUPS.map(([group], index) => [group, index]),
);

const humanizeToolName = (name: string) => {
  const words = name.replaceAll("_", " ");
  return words.slice(0, 1).toUpperCase() + words.slice(1);
};

type AgentToolDescriptorShape = typeof AgentToolDescriptor.Type;

const descriptorsFrom = (
  group: string,
  toolkit: { readonly tools: Record<string, Tool.Any> },
): ReadonlyArray<AgentToolDescriptorShape> =>
  Object.values(toolkit.tools).map((tool) => ({
    name: tool.name,
    title: Option.getOrElse(Context.getOption(tool.annotations, Tool.Title), () =>
      humanizeToolName(tool.name),
    ),
    description: Tool.getDescription(tool) ?? "",
    group,
    readonly: Context.get(tool.annotations, Tool.Readonly),
  }));

const namesOf = (toolkit: { readonly tools: Record<string, Tool.Any> }) =>
  new Set(Object.keys(toolkit.tools));

/** Device tools stay hidden unless the credential carries the device capability and a thread. */
export const deviceAgentToolNames = namesOf(DeviceToolkit);

/** Browser tools stay hidden unless the credential carries preview and a thread. */
export const previewAgentToolNames = namesOf(PreviewToolkit);
const computerAgentToolNames = namesOf(ComputerToolkit);

export const unsupportedHostToolMessage = (name: string, platform: NodeJS.Platform) => {
  if (platform === "darwin") return undefined;
  if (deviceAgentToolNames.has(name)) return "Device tools require a macOS server.";
  if (computerAgentToolNames.has(name)) return "Computer control requires a macOS server.";
  return undefined;
};

export const agentToolCatalog: ReadonlyArray<AgentToolDescriptorShape> = AGENT_TOOL_GROUPS.flatMap(
  ([group, toolkit]) => descriptorsFrom(group, toolkit),
).toSorted((left, right) => {
  const groupDelta =
    (GROUP_RANK.get(left.group) ?? GROUP_RANK.size) -
    (GROUP_RANK.get(right.group) ?? GROUP_RANK.size);
  return groupDelta === 0 ? left.name.localeCompare(right.name) : groupDelta;
});

/** Short tool purposes shared by native tool-search catalogs and `t3_tool` indexes. */
export const toolPurposes: Readonly<Record<string, string>> = {
  ask_user: "Ask on a card",
  bot_memory: "Edit your saved notes",
  computer_action: "Click or type in an app",
  computer_open: "Lease desktop control",
  computer_release: "Release desktop lease",
  computer_screenshot: "Capture an app image",
  computer_snapshot: "Read app accessibility",
  computer_status: "Check desktop lease",
  council: "Compare subagent answers",
  create_threads: "Create top-level chats",
  debug_log: "Read chat runtime logs",
  delegate_task: "Start a subagent",
  delete_scheduled_task: "Delete a schedule",
  device_close: "Close a device panel",
  device_list: "List device hosts and sims",
  device_open: "Open simulator controls",
  device_screenshot: "Capture device image",
  list_api_keys: "Project keys",
  list_scheduled_tasks: "List project schedules",
  merge_task: "Merge subagent work",
  message_bot: "Tell the user's bot",
  model_preferences: "Read user model rankings",
  monitor_list: "List monitors and logs",
  monitor_start: "Run a background waiter",
  monitor_stop: "Stop process group",
  orchestrator_capabilities: "Find models and accounts",
  overview_offer_action: "Offer a chat action",
  prepare_api_key: "Use a saved key privately",
  preview_act: "Click or type in a tab",
  preview_dialog: "Handle a browser dialog",
  preview_evaluate: "Run JS in preview tab",
  preview_navigate: "Go to a URL or local port",
  preview_open: "Open browser preview",
  preview_recording_start: "Record a tab",
  preview_recording_stop: "Save tab recording",
  preview_resize: "Set browser viewport",
  preview_set_appearance: "Set light or dark mode",
  preview_snapshot: "Read browser snapshot",
  preview_status: "List browser tabs",
  preview_wait_for: "Await browser condition",
  qa_sandbox: "Test UI with fake models",
  read_x_post: "Read an X post",
  report_progress: "Update live progress card",
  request_api_key: "Default or key card",
  request_secret: "Ask for a secret",
  schedule_task: "Create or edit a schedule",
  scheduled_task_runs: "List schedule outcomes",
  search_x: "Search X posts",
  show_card: "Show a native card",
  t3_link_files: "Read a linked chat's folder",
  t3_mcp_server_update: "Configure an MCP server",
  t3_mcp_servers_read: "List MCP servers",
  t3_pending_request_list: "List unanswered cards",
  t3_pending_request_read: "Read a question's options",
  t3_pending_request_respond: "Answer a card",
  t3_project_list: "List registered projects",
  t3_thread_interrupt: "Interrupt a running turn",
  t3_thread_list: "List chats and task IDs",
  t3_thread_read: "Read chat history",
  t3_thread_search: "Search all chats",
  t3_thread_send: "Message a chat or subagent",
  t3_thread_update: "Edit chat metadata & queue, next model",
  t3_thread_wait: "Wait for a run to finish",
  t3_workflow_stop: "Stop a Claude workflow",
  task_cancel: "Cancel subagent work",
  task_status: "Read subagent status/report/team",
  team_board: "Share claims, notes & handoffs",
  unwatch_chats: "Stop watching chats",
  usage_limits: "Quotas, pace and resets",
  watch_chats: "Wake on chat events",
  webhook_preview: "Test a webhook template",
  workflow: "Run a team workflow",
  ...(ModelRoutingHook.extensionMcpTools === null
    ? {}
    : {
        [ModelRoutingHook.extensionMcpTools.toolName]: ModelRoutingHook.extensionMcpTools.purpose,
      }),
};

/** The native discovery prompt uses the purpose of each tool as its index. */
const discoveryTools = [
  ...agentToolCatalog,
  ...descriptorsFrom("bots", BotToolkit),
  ...(ModelRoutingExtensionToolkit === null
    ? []
    : descriptorsFrom("models", ModelRoutingExtensionToolkit)),
];
export const agentToolNames: ReadonlySet<string> = new Set(discoveryTools.map(({ name }) => name));

export const agentToolDiscoveryCatalog = (visible: (name: string) => boolean) =>
  discoveryTools
    .filter(({ name }) => visible(name))
    .map(({ name, description, title }) => {
      const hint = toolPurposes[name];
      if (hint !== undefined) return `${name} — ${hint}`;
      const purpose = description.split(/(?<=[.!?])\s|\n/u, 1)[0]?.trim();
      return `${name} — ${purpose && purpose.length <= 120 ? purpose : title}`;
    })
    .join("\n");

/**
 * Policy is the user's tool toggle. Device and preview capabilities stay the
 * credential gate (`enableAgentBrowserAccess`, project overrides, device
 * onboarding). A policy that allows a tool does not grant either capability.
 * External clients have no thread, so they follow the global policy and never
 * see device or browser tools.
 */
export const agentToolListVisible = (
  policy: AgentToolPolicy,
  name: string,
  scope: McpInvocationScope | undefined,
  chatControls: Pick<ChatControls.ChatControls["Service"], "subagentsEnabled">,
  behavior: AgentBehaviorLevels = currentAgentBehavior(),
  teamBoardListed?: (threadId: ThreadId) => boolean,
  hostPlatform: NodeJS.Platform = "darwin",
  linkFilesListed?: (threadId: ThreadId) => boolean,
) => {
  if (unsupportedHostToolMessage(name, hostPlatform)) return false;
  if (!isAgentToolEnabled(policy, name, scope?.thread?.providerInstanceId)) return false;
  if (scope?.thread !== undefined && isOverviewThreadId(scope.thread.threadId))
    return (
      scope.capabilities.has("orchestration") &&
      OVERVIEW_T3_MCP_TOOLS.includes(`mcp__t3-code__${name}`)
    );
  if (name === OVERVIEW_OFFER_ACTION_TOOL) {
    return (
      scope?.thread !== undefined &&
      scope.capabilities.has("orchestration") &&
      isOverviewThreadId(scope.thread.threadId)
    );
  }
  if (name === LINK_FILES_TOOL) {
    return (
      scope?.thread !== undefined &&
      scope.capabilities.has("orchestration") &&
      linkFilesListed?.(scope.thread.threadId) === true
    );
  }
  if (name === TEAM_BOARD_TOOL) {
    return (
      scope?.thread !== undefined &&
      scope.capabilities.has("orchestration") &&
      chatControls.subagentsEnabled(scope.thread.threadId) &&
      teamBoardListed?.(scope.thread.threadId) === true
    );
  }
  // Settings > Bots: message_bot only while a bot exists, bot tools only in its own chat.
  const bot = botToolVisible(name, scope);
  if (bot !== undefined) return bot;
  // No thread means an external client; the per-chat switch does not apply.
  if (
    isSubagentOrchestrationTool(name) &&
    scope?.thread !== undefined &&
    !chatControls.subagentsEnabled(scope.thread.threadId)
  ) {
    return false;
  }
  if (name === "workflow") {
    // Listed only while the Workflows beta is on, so other agents never pay for it.
    return (
      scope?.thread !== undefined &&
      scope.capabilities.has("orchestration") &&
      workflowsBetaEnabled()
    );
  }
  if (name === "model_preferences") {
    // Listed only while the user has ranked something, so nobody pays for an empty answer.
    return (
      scope?.thread !== undefined &&
      scope.capabilities.has("orchestration") &&
      modelPreferencesInUse()
    );
  }
  if (
    ModelRoutingHook.extensionMcpTools !== null &&
    name === ModelRoutingHook.extensionMcpTools.toolName
  ) {
    return (
      scope?.thread !== undefined &&
      scope.capabilities.has("orchestration") &&
      ModelRoutingHook.isPreferenceToolActive()
    );
  }
  if (name === "report_progress") {
    // Listed only at Settings > Agents token use High, the only level that shows progress.
    return scope?.thread !== undefined && behavior.tokens === "high";
  }
  if (name === "show_card" || name === "debug_log" || computerAgentToolNames.has(name)) {
    return scope?.thread !== undefined && scope.capabilities.has("orchestration");
  }
  if (deviceAgentToolNames.has(name)) {
    return scope?.thread !== undefined && scope.capabilities.has("device");
  }
  if (previewAgentToolNames.has(name)) {
    return scope?.thread !== undefined && scope.capabilities.has("preview");
  }
  return true;
};

/** The same availability rules feed the native prompt, tools/list and deferred calls. */
export function agentToolListForScope(
  settings: {
    readonly policy: AgentToolPolicy;
    readonly agentBehavior: AgentBehaviorLevels;
    readonly providerInstances: Parameters<typeof callerUsesCompactCatalog>[0];
    readonly hostPlatform?: NodeJS.Platform;
  },
  scope: McpInvocationScope | undefined,
  chatControls: Pick<ChatControls.ChatControls["Service"], "subagentsEnabled">,
  teamBoardListed?: (threadId: ThreadId) => boolean,
  linkFilesListed?: (threadId: ThreadId) => boolean,
) {
  const instanceId = scope?.thread?.providerInstanceId;
  const compact = callerUsesCompactCatalog(settings.providerInstances, instanceId);
  const deferred = deferredMcpHarness(settings.providerInstances, instanceId);
  const supportsLinkFiles = callerSupportsLinkFiles(settings.providerInstances, instanceId);
  const eagerCards = cardsAreEager(scope?.thread?.threadId, settings.agentBehavior);
  const showCards =
    eagerCards || !compact || deferred !== undefined || settings.agentBehavior.tokens === "low";
  return {
    compact,
    deferred,
    eagerCards,
    visible: (name: string) =>
      name !== T3_MCP_DISPATCH_TOOL &&
      (name !== "show_card" || showCards) &&
      (name !== LINK_FILES_TOOL || supportsLinkFiles) &&
      (name !== "merge_task" ||
        !compact ||
        deferred !== undefined ||
        settings.agentBehavior.tokens === "low") &&
      agentToolListVisible(
        settings.policy,
        name,
        scope,
        chatControls,
        settings.agentBehavior,
        teamBoardListed,
        settings.hostPlatform,
        linkFilesListed,
      ),
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Ids of `tools/list` requests in one HTTP body. Undefined when the body is not a list. */
export const mcpRequestIds = (
  raw: string,
  method: "tools/list" | "tools/call",
): ReadonlySet<string> | undefined => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  const ids = new Set<string>();
  for (const message of messages) {
    if (!isRecord(message) || message.method !== method) continue;
    if (typeof message.id === "string" || typeof message.id === "number")
      ids.add(String(message.id));
  }
  return ids.size === 0 ? undefined : ids;
};
export const toolsListRequestIds = (raw: string) => mcpRequestIds(raw, "tools/list");

/** Attach MCP `_meta` entries to matching listed tools (e.g. Claude Code's `anthropic/alwaysLoad`). */
export const withToolMeta =
  (metaByTool: Readonly<Record<string, Readonly<Record<string, unknown>>>>): ToolsListTransform =>
  (tool) => {
    if (typeof tool.name !== "string") return tool;
    const extra = metaByTool[tool.name];
    if (!extra) return tool;
    const existing = isRecord(tool._meta) ? tool._meta : undefined;
    return { ...tool, _meta: { ...existing, ...extra } };
  };

export const withTeamBoardToolMeta = withToolMeta({
  [TEAM_BOARD_TOOL]: { "anthropic/alwaysLoad": true },
});

/** Changes one listed tool; returns the same object when nothing changes. */
export type ToolsListTransform = (tool: Record<string, unknown>) => Record<string, unknown>;
export type ToolsCatalogTransform = (tools: ReadonlyArray<unknown>) => ReadonlyArray<unknown>;

/** The tools whose input carries `grades` (Settings' grading switch). */
const GRADED_TOOLS: ReadonlySet<string> = new Set([
  "delegate_task",
  "t3_thread_send",
  "task_status",
]);

/** Removes the `grades` input from the subagent tools, for when Settings turns grading off. */
export const withoutGrades: ToolsListTransform = (tool) => {
  const schema = tool.inputSchema;
  if (typeof tool.name !== "string" || !GRADED_TOOLS.has(tool.name) || !isRecord(schema)) {
    return tool;
  }
  const properties = schema.properties;
  if (!isRecord(properties) || !("grades" in properties)) return tool;
  const { grades: _grades, ...rest } = properties;
  return { ...tool, inputSchema: { ...schema, properties: rest } };
};

/**
 * Where a router picks, delegate_task says that leaving `target` out means Auto, and what Auto
 * knows. Elsewhere nobody asks why a lead names a model.
 */
export const withAutoTarget =
  (routerOn: boolean): ToolsListTransform =>
  (tool) => {
    if (tool.name !== "delegate_task") return tool;
    const schema = tool.inputSchema;
    if (!isRecord(schema) || !isRecord(schema.properties)) return tool;
    const { target } = schema.properties;
    const fields = isRecord(target) && isRecord(target.properties) ? target.properties : undefined;
    if (!routerOn) {
      const { modelReason: _modelReason, ...properties } = schema.properties;
      if (!isRecord(target) || fields === undefined)
        return { ...tool, inputSchema: { ...schema, properties } };
      const { models: _models, ...named } = fields;
      return {
        ...tool,
        inputSchema: {
          ...schema,
          properties: { ...properties, target: { ...target, properties: named } },
        },
      };
    }
    if (!isRecord(target)) return tool;
    const model = fields?.model;
    return {
      ...tool,
      inputSchema: {
        ...schema,
        properties: {
          ...schema.properties,
          target: {
            ...target,
            description:
              "Omit: Auto knows the user's preferences, each model's results and live plan limits, and reads the brief, images and audio. When the user lists the models to use, pass them as `models`.",
            ...(isRecord(model) && typeof model.description === "string"
              ? {
                  properties: {
                    ...fields,
                    model: {
                      ...model,
                      description: model.description.replace(" Omit to inherit.", ""),
                    },
                  },
                }
              : {}),
          },
        },
      },
    };
  };

export const withTeamBoardHandOffs =
  (enabled: boolean): ToolsListTransform =>
  (tool) => {
    if (tool.name !== TEAM_BOARD_TOOL) return tool;
    const schema = tool.inputSchema;
    if (!isRecord(schema) || !isRecord(schema.properties)) return tool;
    if (enabled)
      return {
        ...tool,
        description: `${tool.description} wait.on sets a wait. Lead sets wait.for. wait.cancel clears it. plan checks lead branch merges.`,
      };
    const { wait: _wait, plan: _plan, ...properties } = schema.properties;
    return { ...tool, inputSchema: { ...schema, properties } };
  };

/** Drivers whose models read tool schemas through Gemini's API. */
const GEMINI_SCHEMA_DRIVERS: ReadonlySet<string> = new Set(["antigravity"]);

/** A built-in instance is listed under its driver's name and may be missing from settings. */
export const callerReadsGeminiSchemas = (
  instances: Readonly<Record<string, { readonly driver: string } | undefined>>,
  instanceId: string | undefined,
): boolean =>
  instanceId !== undefined &&
  GEMINI_SCHEMA_DRIVERS.has(
    resolveMcpProviderInstance(instances, instanceId)?.driver ?? instanceId,
  );

/** A bot's own chat running on Claude Code, which reads `anthropic/alwaysLoad`. */
export const callerIsClaudeBot = (
  instances: Readonly<Record<string, { readonly driver: string } | undefined>>,
  scope: Pick<McpInvocationScope, "thread"> | undefined,
): boolean => {
  const instanceId = scope?.thread?.providerInstanceId;
  return (
    instanceId !== undefined &&
    botThreadInfo(scope?.thread?.threadId) !== undefined &&
    (resolveMcpProviderInstance(instances, instanceId)?.driver ?? instanceId) === "claudeAgent"
  );
};

/**
 * The tools a bot uses nearly every turn. Claude Code hides MCP tools behind ToolSearch
 * unless a tool asks to load up front, so in a bot's own chat these do, and nothing else.
 * show_card gets the same mark from eager cards (a bot chat's cards are always eager).
 */
export const withBotAlwaysLoad = withToolMeta(
  Object.fromEntries(
    [
      "bot_memory",
      "watch_chats",
      "t3_thread_list",
      "t3_thread_read",
      "t3_thread_send",
      "create_threads",
    ].map((name) => [name, { "anthropic/alwaysLoad": true }]),
  ),
);

const geminiSafeSchema = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    let changed = false;
    const items = value.map((item) => {
      const next = geminiSafeSchema(item);
      changed ||= next !== item;
      return next;
    });
    return changed ? items : value;
  }
  if (!isRecord(value)) return value;
  let result: Record<string, unknown> | undefined;
  for (const [key, child] of Object.entries(value)) {
    // Values, not schemas: nothing inside them is a keyword.
    if (key === "const" || key === "default" || key === "examples") continue;
    if (key === "enum" && Array.isArray(child)) {
      const kept = child.filter((choice) => choice !== null && choice !== "");
      if (kept.length === child.length) continue;
      result ??= { ...value };
      if (kept.length === 0) delete result.enum;
      else result.enum = kept;
      continue;
    }
    const next = geminiSafeSchema(child);
    if (next === child) continue;
    result ??= { ...value };
    result[key] = next;
  }
  return result ?? value;
};

/**
 * Gemini refuses a whole request when any tool lists `null` or `""` as an
 * `enum` choice. A nullable field keeps `null` in its `type`, so it can still be
 * cleared.
 */
export const withGeminiSafeEnums: ToolsListTransform = (tool) => {
  const next = geminiSafeSchema(tool.inputSchema);
  return next === tool.inputSchema ? tool : { ...tool, inputSchema: next };
};

const rewriteToolsListValue = (
  value: unknown,
  ids: ReadonlySet<string>,
  visible: (name: string) => boolean,
  transform?: ToolsListTransform,
  transformCatalog?: ToolsCatalogTransform,
): { readonly value: unknown; readonly changed: boolean } => {
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const rewritten = rewriteToolsListValue(item, ids, visible, transform, transformCatalog);
      changed ||= rewritten.changed;
      return rewritten.value;
    });
    return changed ? { value: next, changed } : { value, changed: false };
  }
  if (!isRecord(value)) return { value, changed: false };
  const id = value.id;
  const idKey = typeof id === "string" || typeof id === "number" ? String(id) : undefined;
  if (idKey === undefined || !ids.has(idKey)) return { value, changed: false };
  const result = value.result;
  if (!isRecord(result) || !Array.isArray(result.tools)) return { value, changed: false };
  let changed = false;
  const tools = result.tools.flatMap((tool) => {
    if (!isRecord(tool) || typeof tool.name !== "string") return [tool];
    if (!visible(tool.name)) {
      changed = true;
      return [];
    }
    const next = transform ? transform(tool) : tool;
    if (next !== tool) changed = true;
    return [next];
  });
  const catalog = transformCatalog?.(tools) ?? tools;
  if (!changed && catalog === tools) return { value, changed: false };
  return { value: { ...value, result: { ...result, tools: catalog } }, changed: true };
};

const rewriteJsonDocument = (
  raw: string,
  ids: ReadonlySet<string>,
  visible: (name: string) => boolean,
  transform?: ToolsListTransform,
  transformCatalog?: ToolsCatalogTransform,
): string | undefined => {
  const body = raw.trim();
  if (body.length === 0) return undefined;
  try {
    const rewritten = rewriteToolsListValue(
      JSON.parse(body),
      ids,
      visible,
      transform,
      transformCatalog,
    );
    if (!rewritten.changed) return raw;
    const prefix = raw.slice(0, raw.indexOf(body));
    const suffix = raw.slice(raw.indexOf(body) + body.length);
    return `${prefix}${JSON.stringify(rewritten.value)}${suffix}`;
  } catch {
    return undefined;
  }
};

/**
 * Drop tools the caller must not see from a `tools/list` HTTP body.
 * JSON, newline-delimited JSON, and `data:` SSE frames are covered.
 * Bodies that are not a list result are returned unchanged.
 */
export const rewriteToolsListBody = (
  text: string,
  ids: ReadonlySet<string>,
  visible: (name: string) => boolean,
  transform?: ToolsListTransform,
  transformCatalog?: ToolsCatalogTransform,
): string =>
  rewriteMcpResponseBody(text, (payload) =>
    rewriteJsonDocument(payload, ids, visible, transform, transformCatalog),
  );

export const rewriteMcpResponseBody = (
  text: string,
  rewriteDocument: (payload: string) => string | undefined,
): string => {
  // A JSON tool description can contain the letters "data:", so only a body
  // that begins as an event stream is framed that way.
  const trimmedStart = text.trimStart();
  if (
    trimmedStart.startsWith("data:") ||
    trimmedStart.startsWith("event:") ||
    trimmedStart.startsWith(":")
  ) {
    let changed = false;
    const next = text
      .split("\n\n")
      .map((block) =>
        block
          .split("\n")
          .map((line) => {
            if (!line.startsWith("data:")) return line;
            const payload = line.slice("data:".length).trimStart();
            const rewritten = rewriteDocument(payload);
            if (rewritten === undefined || rewritten === payload) return line;
            changed = true;
            return `data: ${rewritten.trim()}`;
          })
          .join("\n"),
      )
      .join("\n\n");
    return changed ? next : text;
  }
  const whole = rewriteDocument(text);
  if (whole !== undefined) return whole;
  if (!text.includes("\n")) return text;
  let changed = false;
  const lines = text.split("\n").map((line) => {
    if (line.trim().length === 0) return line;
    const rewritten = rewriteDocument(line);
    if (rewritten === undefined || rewritten === line) return line;
    changed = true;
    return rewritten.trim();
  });
  return changed ? lines.join("\n") : text;
};
