import { AGENT_EFFORT_GUIDANCE } from "./agentEffort.ts";
import { MODELSCOPE_QWEN_INSTANCE_ID } from "@t3tools/contracts";
import { TEAM_BOARD_DESCRIPTION } from "../teamBoard/model.ts";
import type { ToolsListTransform } from "./AgentToolCatalog.ts";
import { compactAdvertisedInput } from "./advertisedJsonSchema.ts";
const eagerRegistryAgents = new Set(["devin", "hermes", "kimi", "kimi-code"]);
const outputSchemaIgnoredRegistryAgents = new Set([
  "claude-acp",
  "hermes",
  "kimi",
  "kimi-code",
  "minimax-code",
  "qwen",
  "qwen-code",
]);

export interface McpProviderInstanceLike {
  readonly driver: string;
  readonly config?: unknown;
}

const SYNTHESIZED_PROVIDER_INSTANCES: Readonly<Record<string, McpProviderInstanceLike>> = {
  [MODELSCOPE_QWEN_INSTANCE_ID]: { driver: "acpRegistry", config: { agentId: "qwen-code" } },
};

/**
 * Resolve an instance from settings or the synthesized ModelScope definition.
 * ModelScope respects an explicit user override in `settings.providerInstances`.
 */
export function resolveMcpProviderInstance(
  instances: Readonly<Record<string, McpProviderInstanceLike | undefined>>,
  instanceId: string | undefined,
): McpProviderInstanceLike | undefined {
  if (instanceId === undefined) return undefined;
  return instances[instanceId] ?? SYNTHESIZED_PROVIDER_INSTANCES[instanceId];
}

/** Antigravity's refresh of a live MCP catalog is unverified. */
export function callerSupportsLinkFiles(
  instances: Readonly<Record<string, { readonly driver: string } | undefined>>,
  instanceId: string | undefined,
): boolean {
  if (instanceId === undefined) return false;
  const driver = resolveMcpProviderInstance(instances, instanceId)?.driver ?? instanceId;
  return driver !== "antigravity" && driver !== "antigravity_pro";
}

/**
 * Harnesses proven never to forward MCP `outputSchema` to their model (verified from
 * harness source/binaries and live A/B probes). Harnesses with Code Mode / programmatic
 * tool calling (`codex`, `opencode`, `pi`, `mistral-vibe`) and opaque harnesses
 * (`cursor`, `github-copilot-cli`, generic ACP, external clients) keep `outputSchema`.
 * `devin`, `muse`, and Token use Low already omit `outputSchema` via `deferMcpCatalogFor`.
 */
export function callerIgnoresOutputSchema(
  instances: Readonly<
    Record<string, { readonly driver: string; readonly config?: unknown } | undefined>
  >,
  instanceId: string | undefined,
): boolean {
  if (instanceId === undefined) return false;
  const instance = resolveMcpProviderInstance(instances, instanceId);
  const driver = instance?.driver ?? instanceId;
  if (driver === "claudeAgent" || driver === "antigravity" || driver === "grok") return true;
  const config = instance?.config;
  if (driver !== "acpRegistry" || typeof config !== "object" || config === null) return false;
  if (
    "agentId" in config &&
    typeof config.agentId === "string" &&
    outputSchemaIgnoredRegistryAgents.has(config.agentId.trim())
  )
    return true;
  return (
    "commandPath" in config &&
    typeof config.commandPath === "string" &&
    /(?:^|[/\\])(?:claude-agent-acp|hermes(?:-acp)?|kimi(?:-(?:code|steer))?|qwen(?:-code)?|code-acp)(?:\.exe)?$/iu.test(
      config.commandPath.trim(),
    )
  );
}

/**
 * Claude Code shows its model `structuredContent` in place of the text of an answer. It gets no
 * output schemas (above), so an answer may also come without `structuredContent`.
 */
export const callerShowsStructuredContent = (
  instances: Readonly<Record<string, McpProviderInstanceLike | undefined>>,
  instanceId: string | undefined,
): boolean =>
  instanceId !== undefined &&
  (resolveMcpProviderInstance(instances, instanceId)?.driver ?? instanceId) === "claudeAgent";

/** Drop wire `outputSchema` while leaving every model-facing field byte-identical. */
export const withoutOutputSchema: ToolsListTransform = (tool) => {
  if (!("outputSchema" in tool)) return tool;
  const { outputSchema: _omitted, ...rest } = tool;
  return rest;
};

/** ACP registry instance ids are user-defined. Match the configured harness. */
export function callerUsesCompactCatalog(
  instances: Readonly<
    Record<string, { readonly driver: string; readonly config?: unknown } | undefined>
  >,
  instanceId: string | undefined,
): boolean {
  if (instanceId === undefined) return false;
  const instance = resolveMcpProviderInstance(instances, instanceId);
  const driver = instance?.driver ?? instanceId;
  if (driver === "antigravity" || driver === "muse") return true;
  const config = instance?.config;
  if (driver !== "acpRegistry" || typeof config !== "object" || config === null) return false;
  if (
    "agentId" in config &&
    typeof config.agentId === "string" &&
    eagerRegistryAgents.has(config.agentId.trim())
  )
    return true;
  return (
    "commandPath" in config &&
    typeof config.commandPath === "string" &&
    /(?:^|[/\\])(?:devin|hermes(?:-acp)?|kimi(?:-(?:code|steer))?)(?:\.exe)?$/iu.test(
      config.commandPath.trim(),
    )
  );
}

/**
 * MiniMax Code writes every MCP tool into the description of its own `run_code` tool, on every
 * request. It gets the short texts of the compact catalog, and still every tool.
 */
export function callerReadsShortTexts(
  instances: Readonly<Record<string, McpProviderInstanceLike | undefined>>,
  instanceId: string | undefined,
): boolean {
  const instance = resolveMcpProviderInstance(instances, instanceId);
  const config = instance?.config;
  if (instance?.driver !== "acpRegistry" || typeof config !== "object" || config === null)
    return false;
  return (
    ("agentId" in config && config.agentId === "minimax-code") ||
    ("commandPath" in config &&
      typeof config.commandPath === "string" &&
      /(?:^|[/\\])code-acp(?:\.exe)?$/iu.test(config.commandPath.trim()))
  );
}

// Harnesses without MCP tool search forward every listed declaration to the model on
// every request. Behind `t3_tool` they list the core tools and look the rest up when
// needed. Hermes stays eager (DeepSeek V4.1 Flash dropped 41/66 to 35/66, 12-19,
// evals/mcp-tool-use/dispatcher-ab.ts). Qwen Code is not one of them: since 0.31 it defers
// every MCP tool itself and shows only names, so `t3_tool` hid the other names twice.
export function deferredMcpHarness(
  instances: Readonly<
    Record<string, { readonly driver: string; readonly config?: unknown } | undefined>
  >,
  id: string | undefined,
): "devin" | "muse" | "stepCode" | undefined {
  if (id === undefined) return undefined;
  const instance = resolveMcpProviderInstance(instances, id);
  const driver = instance?.driver ?? id;
  if (driver === "muse" || driver === "stepCode") return driver;
  if (driver !== "acpRegistry") return undefined;
  const config = instance?.config;
  if (typeof config !== "object" || config === null) return undefined;
  if (
    "agentId" in config &&
    typeof config.agentId === "string" &&
    config.agentId.trim() === "devin"
  )
    return "devin";
  return "commandPath" in config &&
    typeof config.commandPath === "string" &&
    /(?:^|[/\\])devin(?:\.exe|\.cmd)?$/iu.test(config.commandPath.trim())
    ? "devin"
    : undefined;
}

const descriptions: Readonly<Record<string, string>> = {
  t3_mcp_servers_read: "MCP settings or projectId overrides (unlinked).",
  t3_mcp_server_update:
    "Set command/args/env or url/headers/oauth (full-access/default, unlinked). ${ENV} for keys; null removes; projectId scopes; {enabled} toggles.",
  bot_memory: "Add, edit or remove dated notes.",
  ask_user: "Ask <=4 card questions ('(Recommended)' first); answers arrive as messages.",
  computer_action: "Act on desktop lease via snapshot refs (clickAt needs captureId).",
  computer_open: "Lease desktop control for GUI testing.",
  council: "Ask 2-4 read-only subagents one blind question and compare.",
  device_list: "List device hosts, simulators, emulators.",
  device_open: "Open simulator/emulator and get agent-device command.",
  create_threads: "Create top-level chats only when asked; delegate_task for subagents.",
  delegate_task:
    "Start subagent (no parent history; full brief; reuse clientRequestId only on retry). " +
    AGENT_EFFORT_GUIDANCE,
  list_api_keys: "List project defaults and keys.",
  message_bot: "Tell the user's bot.",
  list_scheduled_tasks: "Schedules, on and never run unless said. scheduledTaskId adds prompt.",
  model_preferences: "User model rankings for a task, resolved to current IDs.",
  monitor_list: "Watchers use includeOutput, jobs use logPath. Don't poll.",
  monitor_start:
    "Paid/10m+ commands here (durable wakes on exit), never in shell. Full-access/default. External waits use restartable.",
  monitor_stop: "Stop monitor and process group.",
  orchestrator_capabilities:
    "Models. Check recentFailure, yourRuns(taskKind). modelSearch, nextCursor. audio via attachmentPaths. " +
    AGENT_EFFORT_GUIDANCE,
  prepare_api_key:
    "Prepare key(s) for SDK env after approval; name + connect for tools; never expose.",
  preview_act: "Act on tab via aria-ref from preview_snapshot or x/y.",
  preview_dialog: "Accept/dismiss tab dialog by id.",
  preview_evaluate: "Run JS in controlled tab and return JSON (preview_snapshot on user tabs).",
  preview_navigate: "Navigate tab via url or target ({kind:'environment-port',port}).",
  preview_open: "Open shared tab (parallel subagents: reuseExistingTab=false + own tabId).",
  preview_recording_start: "Record a shared tab.",
  preview_recording_stop: "Stop and save tab recording.",
  preview_resize: "Resize viewport: fill, freeform(width,height), or preset.",
  preview_snapshot:
    "Tree with aria-ref; since returns `@line -removed`, new lines; save writes PNG.",
  preview_wait_for: "Wait for tab conditions.",
  qa_sandbox: "Start/status/stop isolated app QA with fake models.",
  report_progress: "Update the user's progress card.",
  request_api_key: "Use project default or private key card; never ask in chat.",
  request_secret: "Private secret card; returns a file, never print it.",
  schedule_task: "Create, or patch scheduledTaskId; enabled=false pauses.",
  show_card: "Show native card (text, chats, stats, progress, chart, image, actions, inputs).",
  t3_queue:
    "List/read/edit/cancel/reorder your queued sends on either computer; promote_to_steer delivers now.",
  search_x: "Search X posts (default 7d; deep=all dates; read_x_post for URLs).",
  team_board: TEAM_BOARD_DESCRIPTION,
  t3_link_files: "List, read, search, write or delete files in a linked chat's folder.",
  t3_pending_request_list: "List a thread's pending questions.",
  t3_pending_request_read: "Read pending question and options.",
  t3_pending_request_respond: "Answer pending question card by requestId.",
  t3_thread_organize: "Pin, archive, settle, or snooze a thread (snooze needs snoozedUntil).",
  t3_thread_list: "Chats and task IDs; filter by project; cursor=nextCursor.",
  t3_thread_read:
    "Read chat/activity by threadId/taskId; view=user for human turns; older: beforePosition=prevPosition.",
  t3_thread_search:
    "Find words said in any chat, archived too (all must occur); open hits with t3_thread_read(threadId,itemId).",
  t3_thread_send:
    "Message thread/subagent (peers wake on finish). Questions: t3_pending_request_respond; reviews: delegate_task.",
  t3_thread_update:
    "Edit metadata/queue on either computer; set_model sets next-turn target (direct subagents unless user asked now: userNamedModel=true).",
  t3_thread_wait: "Wait for a run (prefer wakes); timeout leaves it running.",
  task_cancel: "Stop owned subagent, later turns and nested work, or drop queued send.",
  merge_task: "Check subagent merge and return apply command.",
  task_status:
    "Subagent status/report, or team=true/nextCursor. Don't poll; page via nextSummaryOffset.",
  usage_limits: "Provider limits, pace, capacity and resets.",
  workflow: "Run or manage a multi-phase workflow.",
};

// Field guidance that carries a choice the shape cannot express. Keep shared
// fields here once, and put tool-specific mechanics in the description above.
const fieldGuidance: Readonly<Record<string, string>> = {
  attachmentPaths: "Workspace/attachment files, <=50 MiB total.",
  bindToCurrentThread: "Default true. False opens a chat per run.",
  grades: "[{taskId,score:1-6,note}] when below brief.",
  restartable: "Relaunch on restart; read-only checks only, not with durable.",
  silenceMs: "Wake once on silence (re-arms on output); not with durable.",
  wakeOn: "Line regex + exit; false for exit only.",
  expectMinutes: "Wake if running well past this.",
  withEdits: "Include dirty edits in worktree.",
  userNamedModel: "Only when the user named this exact model.",
  userNamedAccount: "Exact user-named account.",
};

const toolFieldGuidance: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  t3_thread_update: {
    target: "Model/options from orchestrator_capabilities (options alone update current model).",
    userNamedModel: "True only when explicitly requested now; never infer.",
  },
  delegate_task: {
    isolation: "Default shared; worktree runs setup at HEAD.",
    teamBoard: "On if shared except research/review.",
    target: "From orchestrator_capabilities; omit to inherit.",
    mode: "Default async; wait returns on result, question or timeout.",
    modelReason:
      "With a model you name yourself: what Auto can't know, e.g. the user asked for it.",
    repositoryPath: "Absolute repo path for scratch chats.",
    runtimeMode: "Inherit unless user asks.",
    timeoutMs: "Default 4m; child keeps running on timeout.",
  },
  monitor_start: {
    durable: "Own process: survives restarts, returns logPath, exit-only wake by default.",
    persistent: "No default timeout.",
  },
  preview_snapshot: {
    includeImage: "Include PNG for visual check (default false).",
    save: "Save PNG and return screenshotPath.",
  },
  schedule_task: {
    secretRef: "One-use request_secret ref.",
    signature: "HMAC-SHA256 of raw body.",
    schedule:
      "interval everyMs (hours 09:00-17:00), fixed_time timeOfDay (HH:mm, runMissed), once runAt (UTC ISO, catches up), webhook.",
    weekdays: "0=Sun..6=Sat, default daily.",
  },
  t3_link_files: {
    link: "Link id; omit with one link.",
  },
  t3_thread_read: {
    itemId: "Full item text; page via textOffset=nextTextOffset.",
  },
  t3_thread_send: {
    mode: "Across computers use auto, steer, or queue (never restart). Auto steers; queue waits if busy.",
  },
};

export const withCompactAgentCatalog: ToolsListTransform = (tool) => {
  if (typeof tool.name !== "string" || typeof tool.description !== "string") return tool;
  const name = tool.name;
  return {
    ...tool,
    description: descriptions[name] ?? tool.description.split(/(?<=[.!?])\s|\n/u, 1)[0],
    inputSchema: compactAdvertisedInput(
      tool.inputSchema,
      (field) => toolFieldGuidance[name]?.[field] ?? fieldGuidance[field],
    ),
  };
};
