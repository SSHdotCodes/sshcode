import { AGENT_EFFORT_GUIDANCE } from "../../agentEffort.ts";
import {
  OVERVIEW_OFFER_ACTION_TOOL,
  OverviewActionOffer,
  OverviewOfferActionInput,
  MonitorStartInput,
  MonitorStartResult,
  MonitorStopInput,
  MonitorStopResult,
  MonitorListResult,
} from "@t3tools/contracts";
import * as MonitorMcpService from "../../MonitorMcpService.ts";
import {
  OrchestratorMcpCapabilitiesInput,
  OrchestratorMcpCapabilitiesResult,
  OrchestrationV2StopWorkflowInput,
  OrchestratorMcpCreateThreadsInput,
  OrchestratorMcpCreateThreadsResult,
  OrchestratorMcpCouncilInput,
  OrchestratorMcpCouncilResult,
  OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpDelegateTaskResult,
  OrchestratorMcpDeleteScheduledTaskInput,
  OrchestratorMcpDeleteScheduledTaskResult,
  OrchestratorMcpAskUserInput,
  OrchestratorMcpAskUserResult,
  OrchestratorMcpRequestApiKeyResult,
  OrchestratorMcpRequestSecretInput,
  OrchestratorMcpRequestSecretResult,
  OrchestratorMcpFailure,
  ScheduledTaskListRunsInput,
  ScheduledTaskListRunsResult,
  ScheduledTaskPreviewWebhookInput,
  ScheduledTaskPreviewWebhookResult,
  OrchestratorMcpListScheduledTasksInput,
  OrchestratorMcpListScheduledTasksResult,
  OrchestratorMcpSaveScheduledTaskInput,
  OrchestratorMcpScheduleTaskResult,
  OrchestratorMcpTaskCancelInput,
  OrchestratorMcpTaskCancelResult,
  OrchestratorMcpMergeTaskInput,
  OrchestratorMcpMergeTaskResult,
  OrchestratorMcpTaskStatusInput,
  OrchestratorMcpTaskTeamResult,
  OrchestratorMcpThreadInterruptInput,
  OrchestratorMcpThreadInterruptResult,
  OrchestratorMcpThreadListInput,
  OrchestratorMcpThreadListResult,
  OrchestratorMcpThreadReadInput,
  OrchestratorMcpThreadReadResult,
  OrchestratorMcpThreadSendInput,
  OrchestratorMcpThreadSendResult,
  OrchestratorMcpThreadWaitInput,
  OrchestratorMcpThreadWaitResult,
  ThreadMetadataMcpUpdateInput,
  ThreadMetadataMcpUpdateResult,
} from "@t3tools/contracts";
import {
  ApiKeyConnection,
  ApiKeyPublicOptions,
  ApiKeyName,
  ApiKeyScope,
  ApiKeyExpiry,
  ApiKeyError,
} from "@t3tools/contracts";
import * as ApiKeyStore from "../../../secrets/ApiKeyStore.ts";
import { Tool, Toolkit } from "effect/ai";
import * as Schema from "effect/Schema";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import * as MergeTaskMcpService from "../../MergeTaskMcpService.ts";
import * as ThreadMetadataMcpService from "../../ThreadMetadataMcpService.ts";
import { TeamBoardToolInput } from "../../../teamBoard/TeamBoard.ts";
import { TEAM_BOARD_DESCRIPTION, TEAM_BOARD_TOOL } from "../../../teamBoard/model.ts";

import { UsageLimitsInput, UsageLimitsResult } from "../../OrchestratorUsageLimits.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  OrchestratorMcpService.OrchestratorMcpService,
];
const threadMetadataDependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  ThreadMetadataMcpService.ThreadMetadataMcpService,
];

const OrchestratorCapabilitiesTool = Tool.make("orchestrator_capabilities", {
  description:
    "6/provider. taskKind scopes yourRuns. providerInstanceId, modelSearch for old IDs, cursor=nextCursor, includeOptions. images:false no vision, audio:true hears attachmentPaths, audioVideo:true hears/sees. Avoid accountUnavailable/recentFailure. Retry credit warnings. usage_limits." +
    " " +
    AGENT_EFFORT_GUIDANCE,
  parameters: OrchestratorMcpCapabilitiesInput,
  success: OrchestratorMcpCapabilitiesResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Get orchestration capabilities")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const UsageLimitsTool = Tool.make("usage_limits", {
  description:
    "Provider quotas, credits, resets and freshness. Refreshes stale readings for up to 3s. Use to choose subagent providers; spare quota is no reason to delegate. limited is authoritative; 100% can be rounded.",
  parameters: UsageLimitsInput,
  success: UsageLimitsResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Get provider usage limits")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

export const DelegateTaskTool = Tool.make("delegate_task", {
  description:
    "Start a child owned by this thread with a self-contained task brief and no parent history. Async wakes on finish. Worktree uses the last local commit, without uncommitted edits unless withEdits=true. Pass an absolute repositoryPath in a scratch chat. Inherits settings; modes may step down. Use a new clientRequestId for each task or independent review round (reuse only for retries). Follow up via t3_thread_send with its taskId. IDs/keys work in every thread tool and task_status/cancel until workspace removal. Wait returns on result, question or waitTimedOut; page via nextSummaryOffset. " +
    AGENT_EFFORT_GUIDANCE,
  parameters: OrchestratorMcpDelegateTaskInput,
  success: OrchestratorMcpDelegateTaskResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Delegate a child task")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const TaskStatusTool = Tool.make("task_status", {
  description:
    "Read one subagent's status or clipped report. Use team=true for your direct children, questions first, or team=nextCursor for the next 12. Don't poll running tasks. Wakes deliver results. Pass waitForChangeMs to wait for a status change, up to 25 seconds. summary is the original result; pass nextSummaryOffset or a wake's UTF-16 offset as summaryOffset. latestTerminal* covers later non-monitor turns, omitted when they would repeat summary. workState: working, waiting_for_children or result_available. failure may be retryable; hasPendingChildRuns flags later turns. Wakes and terminal reads ack delivery. Team reads never do.",
  parameters: OrchestratorMcpTaskStatusInput,
  success: Schema.Union([OrchestratorMcpDelegateTaskResult, OrchestratorMcpTaskTeamResult]),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Get delegated task status")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const TaskCancelTool = Tool.make("task_cancel", {
  description:
    "Stop an owned subagent. Stops later child turns, nested delegates and PR watches; drops a queued send or holds queued turns and stops parent wakes. Works after task end; terminal results stay readable.",
  parameters: OrchestratorMcpTaskCancelInput,
  success: OrchestratorMcpTaskCancelResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Cancel delegated task")
  .annotate(Tool.Destructive, true);

const MergeTaskTool = Tool.make("merge_task", {
  description: "Validate finished subagent merge; return the exact apply command. Lead only.",
  parameters: OrchestratorMcpMergeTaskInput,
  success: OrchestratorMcpMergeTaskResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [...dependencies, MergeTaskMcpService.MergeTaskMcpService],
})
  .annotate(Tool.Title, "Merge delegated task")
  .annotate(Tool.Destructive, true);

const WorkflowStopTool = Tool.make("t3_workflow_stop", {
  description:
    "Stop one running Claude workflow. Pass the coordinator's subagentId from t3_thread_read(view='activity'). Stops all phases/agents without affecting the parent or other workflows.",
  parameters: OrchestrationV2StopWorkflowInput,
  success: Schema.Record(Schema.String, Schema.Never),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Stop a workflow")
  .annotate(Tool.Destructive, true);

export const ScheduleTaskTool = Tool.make("schedule_task", {
  description:
    "Create, edit or pause scheduled work. Pass prompt + schedule to create; scheduledTaskId patches supplied fields; enabled=false pauses. The schedule is an object: {type:'interval',everyMs:3600000}, {type:'fixed_time',timeOfDay:'09:00',weekdays:[1,2,3,4,5]}, {type:'once',runAt:'2027-01-15T14:30:00.000Z'} or {type:'webhook'}. One-shots steer active or start idle threads. Report nextRunAt or webhookSetup (URL copied in app). Binds to this thread by default.",
  parameters: OrchestratorMcpSaveScheduledTaskInput,
  success: OrchestratorMcpScheduleTaskResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Schedule a recurring task")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const ListScheduledTaskRunsTool = Tool.make("scheduled_task_runs", {
  description: "Read recent dispatches and run outcomes. Pass nextCursor as before for older runs.",
  parameters: ScheduledTaskListRunsInput,
  success: ScheduledTaskListRunsResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
}).annotate(Tool.Readonly, true);

const PreviewWebhookTool = Tool.make("webhook_preview", {
  description: "Render a webhook template with a sample request. No dispatch or saved sample.",
  parameters: ScheduledTaskPreviewWebhookInput,
  success: ScheduledTaskPreviewWebhookResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
}).annotate(Tool.Readonly, true);

const ListScheduledTasksTool = Tool.make("list_scheduled_tasks", {
  parameters: OrchestratorMcpListScheduledTasksInput,
  description:
    "List this project’s schedules, or all outside a thread. Pass scheduledTaskId for a full prompt. Edit via schedule_task.",
  success: OrchestratorMcpListScheduledTasksResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "List scheduled tasks")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const DeleteScheduledTaskTool = Tool.make("delete_scheduled_task", {
  description:
    "Permanently remove a scheduledTaskId and stop future runs. To pause it, use schedule_task with enabled=false.",
  parameters: OrchestratorMcpDeleteScheduledTaskInput,
  success: OrchestratorMcpDeleteScheduledTaskResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Delete a scheduled task")
  .annotate(Tool.Destructive, true);

const RequestApiKeyTool = Tool.make("request_api_key", {
  description:
    "Request a missing key or access privately. The owner picks scope and expiry. Only all-chat keys sync across paired machines. Wait for the reply. Batch saved keys with prepare_api_key.",
  parameters: Schema.Struct({
    name: ApiKeyName,
    provider: Schema.optional(ApiKeyName).annotate({
      description:
        "Provider variable for a custom name, e.g. OPENROUTER_API_KEY. Shown on the card; the key goes only there.",
    }),
    label: OrchestratorMcpRequestSecretInput.fields.label,
    reason: OrchestratorMcpRequestSecretInput.fields.reason,
    suggestedScope: Schema.optional(ApiKeyScope),
    suggestedExpiresAt: Schema.optional(ApiKeyExpiry),
    clientRequestId: OrchestratorMcpRequestSecretInput.fields.clientRequestId,
  }),
  success: OrchestratorMcpRequestApiKeyResult,
  failure: Schema.Union([ApiKeyError, OrchestratorMcpFailure]),
  failureMode: "return",
  dependencies: [...dependencies, ApiKeyStore.ApiKeyStore],
}).annotate(Tool.Destructive, false);

const ListApiKeysTool = Tool.make("list_api_keys", {
  description:
    "List project keys. Defaults first, no values. Use prepare_api_key or request_api_key if missing.",
  parameters: Tool.EmptyParams,
  success: Schema.Struct({
    keys: Schema.Array(
      Schema.Struct({
        name: ApiKeyName,
        scope: ApiKeyScope,
        expiresAt: ApiKeyExpiry,
        savedAs: Schema.optional(ApiKeyName),
        account: Schema.optional(Schema.String),
      }),
    ),
  }),
  failure: Schema.Union([ApiKeyError, OrchestratorMcpFailure]),
  failureMode: "return",
  dependencies: [...dependencies, ApiKeyStore.ApiKeyStore],
}).annotate(Tool.Readonly, true);

const PrepareApiKeyTool = Tool.make("prepare_api_key", {
  description:
    "Pass name or batch names. Defaults approve once/chat or repo; others per command. Run the one-use, 60-second ticket here; launcher sets SDK env. Never print, encode, write or extract keys. For owner approval pass name + connect (exact executable + public args or HTTPS endpoint). APIs/proxies: kind/tool='api', variable='API_KEY', delivery='env'. File delivery needs path variable + optional public fileTemplate with one {{KEY}}. Harnesses use env + baseVariable. Never use project defaults for agent login.",
  parameters: Schema.Struct({
    name: Schema.optional(ApiKeyName),
    connect: Schema.optional(
      Schema.Struct({
        device: ApiKeyConnection.fields.device,
        kind: ApiKeyConnection.fields.kind,
        variable: ApiKeyConnection.fields.variable,
        tool: ApiKeyConnection.fields.tool,
        target: ApiKeyConnection.fields.target,
        baseVariable: ApiKeyConnection.fields.baseVariable,
        publicOptions: Schema.optional(ApiKeyPublicOptions),
        args: Schema.optional(
          Schema.Array(Schema.String.check(Schema.isMaxLength(2048))).check(Schema.isMaxLength(32)),
        ),
        delivery: ApiKeyConnection.fields.delivery,
        fileTemplate: ApiKeyConnection.fields.fileTemplate,
      }),
    ),
    names: Schema.optional(
      Schema.Array(ApiKeyName).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
    ),
  }),
  success: Schema.Union([
    Schema.Struct({ command: Schema.String }),
    Schema.Struct({ status: Schema.Literal("asked"), note: Schema.String }),
    Schema.Struct({
      proposed: Schema.Struct({ device: ApiKeyConnection.fields.device, tool: Schema.String }),
      launch: Schema.String,
    }),
    Schema.Struct({
      commands: Schema.Array(
        Schema.Struct({
          name: ApiKeyName,
          command: Schema.String,
        }),
      ),
    }),
  ]),
  failure: Schema.Union([ApiKeyError, OrchestratorMcpFailure]),
  failureMode: "return",
  dependencies: [...dependencies, ApiKeyStore.ApiKeyStore],
})
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Readonly, false);

const CouncilTool = Tool.make("council", {
  description:
    "Ask 2-4 models one question blind. Each runs as a subagent told to stay read-only, seeing only question and context. Use when asked or before hard-to-reverse decisions (architecture, research calls), not routine work. Waits up to timeoutMs (default 15m).",
  parameters: OrchestratorMcpCouncilInput,
  success: OrchestratorMcpCouncilResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Ask a council of models")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const RequestSecretTool = Tool.make("request_secret", {
  description:
    "Ask for a secret on a private card. Reply arrives as a message; never ask in chat or invent one; pass fields for multi-part. Default returns one-use secretRef for tools. For a sudo password or shell token set delivery:'file' (24h TTL; read in commands, never print). Reusable keys: request_api_key.",
  // API keys are asked for with request_api_key; offering them here too only cost tokens.
  parameters: OrchestratorMcpRequestSecretInput.mapFields(
    ({ apiKey: _apiKey, ...fields }) => fields,
  ),
  success: OrchestratorMcpRequestSecretResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Request a secret from the user")
  .annotate(Tool.Destructive, false);

const AskUserTool = Tool.make("ask_user", {
  description:
    "Ask up to four user questions on a card. Put '(Recommended)' first. Answers arrive as messages, possibly mid-turn.",
  parameters: OrchestratorMcpAskUserInput,
  success: OrchestratorMcpAskUserResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Ask the user a question")
  .annotate(Tool.Destructive, false);

export const CreateThreadsTool = Tool.make("create_threads", {
  description:
    'Create top-level chats only when the user asks. Use delegate_task for subagents. Outside a thread, omit projectId for "No project" scratch or pick via t3_project_list. Inherits caller settings; Share checkouts or use fresh scratch folders. Override target/modes per entry; waits <=20s for startup.',
  parameters: OrchestratorMcpCreateThreadsInput,
  success: OrchestratorMcpCreateThreadsResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Create T3 threads")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const ThreadListTool = Tool.make("t3_thread_list", {
  description:
    "List project threads, newest first. Default this project, 20 rows; filter by status/title/settled/snoozed; page via nextCursor. includeDetails adds metadata. Snoozed threads wake on question, failure or finish.",
  parameters: OrchestratorMcpThreadListInput,
  success: OrchestratorMcpThreadListResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "List T3 threads")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const ThreadReadTool = Tool.make("t3_thread_read", {
  description:
    "Latest ~30k chars. messages includes plans, activity tools, user only human messages (newest first). Older beforePosition=prevPosition. Forward fromEnd=false then afterPosition=nextPosition. query does all-words match over whole thread ignoring case, newest first with snippets. Keep query/view and page while search.hasMoreMatches is not false. For full text use itemId alone then textOffset=nextTextOffset (UTF-16). Full child read acks delivery. sourceThreadId defaults here.",
  parameters: OrchestratorMcpThreadReadInput,
  success: OrchestratorMcpThreadReadResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Read a SSHCode thread")
  // Strict so a misspelled paging param fails instead of silently reading from position 0.
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

export const ThreadUpdateTool = Tool.make("t3_thread_update", {
  description:
    "Edit metadata or your queued sends. set_model applies a delegate_task target next turn on either computer. Use options alone for level. Only your direct subagents unless the user explicitly asked for this edit now (target.userNamedModel=true). Omit threadId for self. Use list_queued’s queuedRunId as runId. Workspace and branch unsupported. Reuse clientRequestId on retry.",
  parameters: ThreadMetadataMcpUpdateInput,
  success: ThreadMetadataMcpUpdateResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: threadMetadataDependencies,
})
  .annotate(Tool.Title, "Update SSHCode thread metadata")
  // Reject owner-only picker receipts, switchNow and misspelled target fields.
  .annotate(Tool.Strict, true)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false);

const ThreadSendTool = Tool.make("t3_thread_send", {
  description:
    "Message a T3 thread within your permission modes. Peers wake on finish; independent reviews use delegate_task. Child follow-ups use taskId; a completed task gets a new short taskId and wakes parent (if workspace was removed, delegate again). Answer pending questions via t3_pending_request_respond, never a message. Across computers use auto, steer, or queue (never restart). Auto starts idle or steers busy (child-to-parent auto batches text <=2m; queue wakes now). Reuse clientRequestId only on retry.",
  parameters: OrchestratorMcpThreadSendInput,
  success: OrchestratorMcpThreadSendResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Send to a SSHCode thread")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const ThreadWaitTool = Tool.make("t3_thread_wait", {
  description:
    "Wait for a thread run to finish. Prefer wakes for subagents and peer sends. Omits runId for latest run; idle returns immediately. Timeout leaves work running without acking delegated results.",
  parameters: OrchestratorMcpThreadWaitInput,
  success: OrchestratorMcpThreadWaitResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Wait for a SSHCode thread")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const ThreadInterruptTool = Tool.make("t3_thread_interrupt", {
  description:
    "Interrupt a running turn in any accessible thread. Default: newest interruptible run; terminal/idle threads no-op. clientRequestId dedupes retries.",
  parameters: OrchestratorMcpThreadInterruptInput,
  success: OrchestratorMcpThreadInterruptResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Interrupt a SSHCode thread")
  .annotate(Tool.Destructive, true);

const LinkFilesInput = Schema.Struct({
  op: Schema.Literals(["list", "read", "search", "write", "delete"]),
  link: Schema.optionalKey(Schema.String.annotate({ description: "Link id; omit with one link." })),
  path: Schema.optionalKey(Schema.String),
  depth: Schema.optionalKey(Schema.Int),
  startLine: Schema.optionalKey(Schema.Int),
  lineCount: Schema.optionalKey(Schema.Int),
  query: Schema.optionalKey(Schema.String),
  caseSensitive: Schema.optionalKey(Schema.Boolean),
  baseVersion: Schema.optionalKey(
    Schema.NullOr(Schema.String).annotate({ description: "Current read version; null to create." }),
  ),
  content: Schema.optionalKey(Schema.String),
});

export const LinkFilesTool = Tool.make("t3_link_files", {
  description: "Read or edit files in a linked chat.",
  parameters: LinkFilesInput,
  success: Schema.Struct({ text: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Access a linked chat's folder")
  .annotate(Tool.Destructive, true);

const monitorDependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  MonitorMcpService.MonitorMcpService,
];

const MonitorStartTool = Tool.make("monitor_start", {
  description:
    "Run a monitored shell command (full-access/default). Returns monitorId and wakes on output/exit. Own process >10m: durable:true survives restarts and keeps logPath. External waits: read-only check with restartable:true + silenceMs for stalls (durable takes neither). Default 1h timeout unless persistent:true (max 24h); stops on excessive output. Use line-buffered output and wakeOn regex for milestones. Stop/archive/removal kills the entire process group. Max 8/thread; reuse clientRequestId only on retry.",
  parameters: MonitorStartInput,
  success: MonitorStartResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: monitorDependencies,
})
  .annotate(Tool.Title, "Start a monitor")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const MonitorStopTool = Tool.make("monitor_stop", {
  description:
    "Stop a monitor and its process group. stopped=false if already ended. Prefer native Monitor for native Claude monitors.",
  parameters: MonitorStopInput,
  success: MonitorStopResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: monitorDependencies,
})
  .annotate(Tool.Title, "Stop a monitor")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true);

const MonitorListTool = Tool.make("monitor_list", {
  description:
    "List this thread's monitors. includeOutput=true adds recent output. Wait for wakes instead of polling. Native Claude monitors use Monitor.",
  parameters: Schema.Struct({ includeOutput: Schema.optional(Schema.Boolean) }),
  success: MonitorListResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: monitorDependencies,
})
  .annotate(Tool.Title, "List monitors")
  .annotate(Tool.Readonly, true);

const TeamBoardTool = Tool.make(TEAM_BOARD_TOOL, {
  description: TEAM_BOARD_DESCRIPTION,
  parameters: TeamBoardToolInput,
  success: Schema.Struct({
    claimed: Schema.optionalKey(Schema.Array(Schema.String)),
    notGranted: Schema.optionalKey(Schema.Array(Schema.String)),
    conflicts: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({ file: Schema.String, owner: Schema.String, claim: Schema.String }),
      ),
    ),
    handoffs: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          by: Schema.String,
          commit: Schema.String,
          files: Schema.optionalKey(Schema.Array(Schema.String)),
        }),
      ),
    ),
    posts: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        by: Schema.String,
        kind: Schema.String,
        repo: Schema.optionalKey(Schema.String),
        text: Schema.String,
        files: Schema.optionalKey(Schema.Array(Schema.String)),
        to: Schema.optionalKey(Schema.String),
        replyTo: Schema.optionalKey(Schema.String),
        commit: Schema.optionalKey(Schema.String),
        pinned: Schema.optionalKey(Schema.Boolean),
        part: Schema.optionalKey(Schema.Int),
      }),
    ),
    more: Schema.optionalKey(Schema.Int),
    notice: Schema.optionalKey(Schema.String),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Team board")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false);

const OverviewOfferActionTool = Tool.make(OVERVIEW_OFFER_ACTION_TOOL, {
  description:
    "Offer one action in a chat. The owner must tap the card for it to run. Send needs message text; keep the button label short.",
  parameters: OverviewOfferActionInput,
  success: Schema.Struct({ offer: OverviewActionOffer }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Offer a chat action")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

export const OrchestratorToolkit = Toolkit.make(
  MonitorStartTool,
  MonitorStopTool,
  MonitorListTool,
  OrchestratorCapabilitiesTool,
  UsageLimitsTool,
  DelegateTaskTool,
  CouncilTool,
  TaskStatusTool,
  TaskCancelTool,
  WorkflowStopTool,
  ScheduleTaskTool,
  ListScheduledTasksTool,
  ListScheduledTaskRunsTool,
  PreviewWebhookTool,
  DeleteScheduledTaskTool,
  RequestApiKeyTool,
  ListApiKeysTool,
  PrepareApiKeyTool,
  RequestSecretTool,
  AskUserTool,
  CreateThreadsTool,
  ThreadListTool,
  ThreadReadTool,
  ThreadUpdateTool,
  ThreadSendTool,
  ThreadWaitTool,
  ThreadInterruptTool,
  LinkFilesTool,
  TeamBoardTool,
  OverviewOfferActionTool,
);

/** Deferred-only: visible only through the deferred tool catalog. */
export const MergeTaskToolkit = Toolkit.make(MergeTaskTool);
