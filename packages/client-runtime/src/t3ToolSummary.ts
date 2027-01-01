import { delegatedTaskHandle } from "@t3tools/shared/delegatedTaskHandle";
import { memoizeText } from "@t3tools/shared/memoizeText";
import type { T3McpToolSummaryAction } from "@t3tools/shared/t3McpToolPresentation";

export interface T3ToolSummaryCall {
  readonly input: unknown;
  readonly output: unknown;
  readonly outcome: "completed" | "failed" | "unfinished";
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function id(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

interface ToolResult {
  readonly data?: Record<string, unknown>;
  readonly failed: boolean;
}

/** Reads the structured/JSON MCP result envelopes retained by the provider adapters. */
function readResult(value: unknown, depth = 0): ToolResult {
  if (depth > 4) return { failed: false };
  if (typeof value === "string") {
    try {
      return readResult(JSON.parse(value), depth + 1);
    } catch {
      return { failed: false };
    }
  }
  if (Array.isArray(value)) {
    let data: ToolResult["data"];
    let failed = false;
    for (const block of value) {
      const record = asRecord(block);
      const text = record?.text ?? asRecord(record?.content)?.text;
      const result = readResult(asRecord(text)?.text ?? text, depth + 1);
      data ??= result.data;
      failed ||= result.failed;
    }
    return { ...(data ? { data } : {}), failed };
  }
  const record = asRecord(value);
  if (!record) return { failed: false };
  const failed =
    record.isError === true ||
    record.is_error === true ||
    (typeof record._tag === "string" && /(?:Error|Failure)$/.test(record._tag)) ||
    record.error != null;
  const content = record.structuredContent ?? record.content;
  if (content !== undefined) {
    const result = readResult(content, depth + 1);
    return { ...(result.data ? { data: result.data } : {}), failed: failed || result.failed };
  }
  return { data: record, failed };
}

function readInput(value: unknown): Record<string, unknown> | undefined {
  const input = readResult(value).data;
  // Cursor retains its MCP args envelope; other adapters retain the arguments directly.
  return input && typeof input.toolName === "string" ? asRecord(input.args) : input;
}

/** MCP errors can be returned as data even when the provider completed the tool call. */
export function t3ToolResultIndicatesFailure(output: unknown): boolean {
  if (typeof output === "string") return stringResultIndicatesFailure(output);
  if (output === null || typeof output !== "object") return readResult(output).failed;
  const known = objectResultFailureMemo.get(output);
  if (known !== undefined) return known;
  const failed = readResult(output).failed;
  objectResultFailureMemo.set(output, failed);
  return failed;
}

/**
 * Outputs are immutable once recorded, and reading one JSON-parses it; the
 * timeline asks for every row on every chat switch, several times a row.
 */
const stringResultIndicatesFailure = memoizeText(
  (output) => readResult(output).failed,
  2_000,
  4_000_000,
);
const objectResultFailureMemo = new WeakMap<object, boolean>();

function countEntities(ids: ReadonlyArray<string | undefined>): number {
  return (
    new Set(ids.filter((value) => value !== undefined)).size +
    ids.filter((value) => value === undefined).length
  );
}

function quantity(count: number, noun: string, plural = `${noun}s`): string {
  return `${count} ${count === 1 ? noun : plural}`;
}

/** Label override when a completed tool's output contradicts its default completed wording. */
export function t3ToolOutcomeLabel(
  action: T3McpToolSummaryAction,
  call: T3ToolSummaryCall,
  pullRequestNumber?: number,
): string | undefined {
  if (action !== "watch-pr") return undefined;
  const output = readResult(call.output).data;
  if (output?.watching !== false) return undefined;
  if (pullRequestNumber !== undefined) {
    if (output.state === "merged") return `PR #${pullRequestNumber} already merged`;
    if (output.state === "closed") return `PR #${pullRequestNumber} already closed`;
  }
  return summarizeT3ToolCalls(action, [call]).label;
}

/** Counts successful effects separately from failed or unfinished tool calls. */
export function summarizeT3ToolCalls(
  action: T3McpToolSummaryAction,
  calls: ReadonlyArray<T3ToolSummaryCall>,
): { label: string; failedCount: number } {
  const results = calls.map((call) => {
    const result = readResult(call.output);
    return {
      input: readInput(call.input),
      output: result.data,
      outcome: result.failed ? ("failed" as const) : call.outcome,
    };
  });
  const completed = results.filter((call) => call.outcome === "completed");
  let failedCount = results.filter((call) => call.outcome === "failed").length;
  const selected = completed.length > 0 ? completed : results;
  const times = quantity(selected.length, "time");
  const phrase = (past: string, infinitive: string, object: string) =>
    `${completed.length > 0 ? past : `Tried to ${infinitive}`} ${object}`;
  const entityIds = (key: string) =>
    selected.map((call) => id(call.output?.[key]) ?? id(call.input?.[key]));
  const projectIds = selected.map(
    (call) => id(call.output?.id) ?? id(call.output?.projectId) ?? id(call.input?.projectId),
  );
  const threadIds = selected.map(
    (call) =>
      id(call.output?.threadId) ??
      id(asRecord(call.output?.thread)?.threadId) ??
      id(call.input?.threadId),
  );
  let label: string;
  switch (action) {
    case "thread-send": {
      const messages = countEntities(selected.map((call) => id(call.output?.messageId)));
      const targetsKnown = threadIds.every((value) => value !== undefined);
      const threads = new Set(threadIds).size;
      const object = targetsKnown
        ? messages === threads && messages > 1
          ? `messages to ${quantity(threads, "chat")}`
          : `${quantity(messages, "message")} to ${quantity(threads, "chat")}`
        : quantity(messages, "message");
      label = phrase("Sent", "send", object);
      break;
    }
    case "thread-create": {
      const createdIds: string[] = [];
      const resultsKnown =
        completed.length > 0 &&
        completed.every((call) => {
          const threads = Array.isArray(call.output?.threads) ? call.output.threads : [call.output];
          return threads.every((thread) => {
            const record = asRecord(thread);
            if (record?.status === "rolled_back") return true;
            const threadId = id(record?.threadId);
            if (!threadId) return false;
            createdIds.push(threadId);
            return true;
          });
        });
      label = resultsKnown
        ? `Created ${quantity(new Set(createdIds).size, "chat")}`
        : `Asked for new chats ${times}`;
      break;
    }
    case "delegate":
      label = phrase("Started", "start", quantity(countEntities(entityIds("taskId")), "subagent"));
      break;
    case "council":
      label = phrase("Consulted", "consult", `other models ${times}`);
      break;
    case "thread-read":
    case "thread-wait": {
      const targets = threadIds.every((value) => value !== undefined)
        ? quantity(new Set(threadIds).size, "chat")
        : `chats ${times}`;
      label =
        action === "thread-read"
          ? phrase("Read", "read", targets)
          : phrase("Waited on", "wait on", targets);
      break;
    }
    case "thread-list":
      label = phrase("Listed", "list", `chats ${times}`);
      break;
    case "link-files":
      label = phrase("Read", "read", `a linked chat's folder ${times}`);
      break;
    case "thread-interrupt":
      label = phrase(
        "Requested interrupts for",
        "interrupt",
        quantity(countEntities(threadIds), "chat"),
      );
      break;
    case "workflow-stop":
      label = phrase(
        "Requested stops for",
        "stop",
        quantity(countEntities(entityIds("subagentId")), "workflow"),
      );
      break;
    case "task-status":
      label = phrase("Checked", "check", `on subagents ${times}`);
      break;
    case "task-cancel":
      label = phrase(
        "Asked to stop",
        "stop",
        quantity(countEntities(entityIds("taskId")), "subagent"),
      );
      break;
    case "schedule-create":
      label = phrase(
        "Scheduled",
        "schedule",
        quantity(countEntities(entityIds("scheduledTaskId")), "task"),
      );
      break;
    case "schedule-list":
      label = phrase("Listed", "list", `scheduled tasks ${times}`);
      break;
    case "schedule-history":
      label = phrase("Read", "read", `scheduled task history ${times}`);
      break;
    case "webhook-preview":
      label = phrase("Previewed", "preview", `webhook prompts ${times}`);
      break;
    case "schedule-update":
      label = phrase(
        "Updated",
        "update",
        quantity(countEntities(entityIds("scheduledTaskId")), "scheduled task"),
      );
      break;
    case "schedule-delete":
      // A successful delete can report deleted:false; it still represents a deletion request.
      label = phrase(
        "Requested deletion of",
        "delete",
        quantity(countEntities(entityIds("scheduledTaskId")), "scheduled task"),
      );
      break;
    case "schedule-run":
      label = phrase("Requested", "request", quantity(selected.length, "scheduled task run"));
      break;
    case "thread-configuration":
      label = phrase("Checked", "check", `chat settings ${times}`);
      break;
    case "thread-configure":
      label = phrase("Set", "set", `a chat's model ${times}`);
      break;
    case "thread-fork":
      label = phrase("Requested", "request", quantity(selected.length, "chat fork"));
      break;
    case "thread-merge":
      label = phrase("Requested", "request", quantity(selected.length, "context merge"));
      break;
    case "thread-search":
      label = phrase("Searched", "search", `chats ${times}`);
      break;
    case "thread-transfers":
      label = phrase("Checked", "check", `chat forks ${times}`);
      break;
    case "thread-organize":
      label = phrase("Organized", "organize", `chats ${times}`);
      break;
    case "thread-update":
      label = phrase("Updated", "update", quantity(countEntities(threadIds), "chat"));
      break;
    case "queue-list":
      label = phrase("Listed", "list", `queued messages ${times}`);
      break;
    case "queue-read":
      label = phrase(
        "Read",
        "read",
        quantity(countEntities(entityIds("queuedRunId")), "queued message"),
      );
      break;
    case "queue-edit":
      label = phrase(
        "Edited",
        "edit",
        quantity(countEntities(entityIds("queuedRunId")), "queued message"),
      );
      break;
    case "queue-cancel":
      label = phrase(
        "Requested cancellation of",
        "cancel",
        quantity(countEntities(entityIds("queuedRunId")), "queued run"),
      );
      break;
    case "queue-reorder":
      label = phrase(
        "Reordered",
        "reorder",
        quantity(countEntities(entityIds("queuedRunId")), "queued run"),
      );
      break;
    case "queue-steer":
      label = phrase(
        "Requested steering with",
        "steer with",
        quantity(countEntities(entityIds("queuedRunId")), "queued message"),
      );
      break;
    case "question-list":
      label = phrase("Listed", "list", `pending questions ${times}`);
      break;
    case "question-read":
      label = phrase(
        "Read",
        "read",
        quantity(countEntities(entityIds("requestId")), "pending question request"),
      );
      break;
    case "question-respond":
      label = phrase(
        "Answered",
        "answer",
        quantity(countEntities(entityIds("requestId")), "pending question request"),
      );
      break;
    case "secret-request":
      label = phrase("Asked for", "ask for", quantity(selected.length, "secret"));
      break;
    case "worktree-handoff":
      label = phrase(
        "Handed off to",
        "hand off to",
        quantity(countEntities(entityIds("worktreePath")), "worktree"),
      );
      break;
    case "worktree-list":
      label = phrase("Listed", "list", `workspace branches ${times}`);
      break;
    case "worktree-status":
      label = phrase("Checked", "check", `worktree status ${times}`);
      break;
    case "project-list":
      label = phrase("Listed", "list", `projects ${times}`);
      break;
    case "project-read":
      label = phrase("Read", "read", quantity(countEntities(projectIds), "project"));
      break;
    case "project-create":
      label = phrase("Registered", "register", quantity(countEntities(projectIds), "project"));
      break;
    case "project-update":
      label = phrase("Updated", "update", quantity(countEntities(projectIds), "project"));
      break;
    case "project-delete":
      label = phrase("Deleted", "delete", quantity(countEntities(projectIds), "project"));
      break;
    case "project-clone":
      label = phrase(
        "Cloned",
        "clone",
        quantity(countEntities(entityIds("cwd")), "repository", "repositories"),
      );
      break;
    case "environment-read":
      label = phrase("Checked", "check", `computer preferences ${times}`);
      break;
    case "environment-update":
      label = phrase("Updated", "update", `computer preferences ${times}`);
      break;
    case "attachment-prepare":
      label = phrase(
        "Prepared",
        "prepare",
        quantity(countEntities(entityIds("attachmentId")), "attachment upload"),
      );
      break;
    case "attachment-discard":
      label = phrase(
        "Discarded",
        "discard",
        quantity(countEntities(entityIds("attachmentId")), "pending attachment"),
      );
      break;
    case "attachment-send": {
      // A message can contain several attachments. Count retries by message identity.
      const messages = new Map<string, (typeof selected)[number]>();
      selected.forEach((call, index) =>
        messages.set(id(call.output?.messageId) ?? `call-${index}`, call),
      );
      const attachmentCount = [...messages.values()].reduce(
        (count, call) =>
          count + (Array.isArray(call.input?.attachments) ? call.input.attachments.length : 0),
        0,
      );
      const countsKnown = [...messages.values()].every(
        (call) => Array.isArray(call.input?.attachments) && call.input.attachments.length > 0,
      );
      const targets = threadIds.every((value) => value !== undefined)
        ? ` to ${quantity(new Set(threadIds).size, "chat")}`
        : "";
      label = phrase(
        "Sent",
        "send",
        countsKnown
          ? `${quantity(attachmentCount, "attachment")}${targets}`
          : `attachments${targets} ${times}`,
      );
      break;
    }
    case "link-pr":
      label = phrase("Linked", "link", quantity(selected.length, "pull request"));
      break;
    case "unlink-pr":
      label = phrase("Unlinked", "unlink", quantity(selected.length, "pull request"));
      break;
    case "watch-pr": {
      // No watch starts on a pull request that already merged or closed.
      const unwatched = selected.filter((call) => call.output?.watching === false).length;
      const watching = selected.length - unwatched;
      if (completed.length === 0) {
        label = `Tried to watch ${quantity(selected.length, "pull request")}`;
      } else if (watching === 0) {
        label = `Did not watch ${quantity(unwatched, "pull request")}`;
      } else if (unwatched === 0) {
        label = `Watching ${quantity(watching, "pull request")}`;
      } else {
        label = `Watching ${watching} of ${selected.length} pull requests`;
      }
      break;
    }
    case "unwatch-pr":
      label = phrase(
        "Stopped watching",
        "stop watching",
        quantity(selected.length, "pull request"),
      );
      break;
    case "list-prs":
      label = phrase(
        "Checked",
        "check",
        `linked pull requests${selected.length === 1 ? "" : ` ${times}`}`,
      );
      break;
    case "write-pr-guides": {
      // One call writes many guides, and reports a refusal per guide rather than failing.
      const outcomes = selected.flatMap((call) =>
        Array.isArray(call.output?.guides)
          ? call.output.guides.map((guide) => asRecord(guide)?.outcome)
          : [],
      );
      const started = outcomes.filter((outcome) => outcome !== "failed").length;
      const failed = outcomes.length - started;
      failedCount += failed;
      if (outcomes.length > 0 && started === 0) {
        label = `Could not start ${quantity(failed, "review guide")}`;
      } else {
        label = phrase(
          "Started",
          "start",
          outcomes.length === 0
            ? `review guides ${times}`
            : `${quantity(started, "review guide")}${failed > 0 ? `, ${failed} failed` : ""}`,
        );
      }
      break;
    }
    case "x-post-read":
      label = phrase("Read", "read", quantity(selected.length, "X post"));
      break;
    case "x-search":
      label =
        failedCount > 0
          ? `Tried to search X ${quantity(results.length, "time")} (${failedCount} failed)`
          : phrase("Searched", "search", `X ${times}`);
      break;
    case "read-pr-guide":
      label = phrase("Read", "read", quantity(selected.length, "review guide"));
      break;
    case "browser":
      label = phrase("Used", "use", `browser ${times}`);
      break;
    case "computer":
      label = phrase("Used", "use", `computer controls ${times}`);
      break;
    case "device":
      label = phrase("Used", "use", `device controls ${times}`);
      break;
    case "workflow":
      label = phrase("Managed", "manage", `agent teams ${times}`);
      break;
    case "html-preview":
      label = phrase("Previewed", "preview", quantity(selected.length, "HTML page"));
      break;
    case "html-render":
      label = phrase("Rendered", "render", quantity(selected.length, "HTML page"));
      break;
    case "bot-memory":
      label = phrase("Updated", "update", `memory ${times}`);
      break;
    case "bot-watch":
      label = phrase("Changed", "change", `watched chats ${times}`);
      break;
    case "bot-message":
      label = phrase("Messaged", "message", `the bot ${times}`);
      break;
    case "card":
      label = phrase("Showed", "show", quantity(selected.length, "card"));
      break;
    case "question-ask":
      label = phrase("Asked", "ask", `the user ${times}`);
      break;
    case "monitor-start":
      label = phrase(
        "Started",
        "start",
        quantity(countEntities(entityIds("monitorId")), "monitor"),
      );
      break;
    case "monitor-stop":
      label = phrase("Stopped", "stop", quantity(countEntities(entityIds("monitorId")), "monitor"));
      break;
    case "monitor-list":
      label = phrase("Checked", "check", `monitors ${times}`);
      break;
    case "usage-limits":
      label = phrase("Checked", "check", `provider usage limits ${times}`);
      break;
    case "debug-log":
      label = phrase("Captured", "capture", `debug logs ${times}`);
      break;
    case "model-preferences":
      label = phrase("Read", "read", `model preferences ${times}`);
      break;
    case "progress-report":
      label = phrase("Reported", "report", `progress ${times}`);
      break;
    case "team-board":
      label = phrase("Used", "use", `the team board ${times}`);
      break;
    case "capabilities":
      label = phrase("Checked", "check", `orchestration capabilities ${times}`);
      break;
  }
  return { label, failedCount };
}

/** What the delegation matcher needs from one timeline entry. */
export type DelegationTimelineItem =
  | {
      readonly kind: "card";
      readonly runId: string;
      readonly subagentId: string;
      readonly childThreadId: string | null;
    }
  | {
      readonly kind: "call";
      readonly runId: string;
      readonly failed: boolean;
      /** The task handle or child thread the call returned, when its output is known. */
      readonly taskId?: string | undefined;
      readonly childThreadId?: string | undefined;
    };

/**
 * Indexes of delegate calls whose app-owned subagent card is already in the feed, so the
 * card alone stands for the delegation. A call claims the card its output names; a call
 * without output (still running, or omitted by the adapter) claims the next unclaimed
 * card of its run. Failed calls never match, so a failed delegation keeps its error row.
 */
export function delegationCallsShownAsCards(
  items: ReadonlyArray<DelegationTimelineItem | null | undefined>,
): ReadonlySet<number> {
  const cardByKey = new Map<string, number>();
  const cardsByRun = new Map<string, number[]>();
  items.forEach((item, index) => {
    if (item?.kind !== "card") return;
    cardByKey.set(item.subagentId, index);
    // delegate_task answers with the short handle of the subagent's id.
    cardByKey.set(delegatedTaskHandle(item.subagentId), index);
    if (item.childThreadId !== null) cardByKey.set(item.childThreadId, index);
    const run = cardsByRun.get(item.runId);
    if (run) run.push(index);
    else cardsByRun.set(item.runId, [index]);
  });
  const shown = new Set<number>();
  if (cardByKey.size === 0) return shown;
  const claimed = new Set<number>();
  const unmatched: number[] = [];
  items.forEach((item, index) => {
    if (item?.kind !== "call" || item.failed) return;
    const card = [item.taskId, item.childThreadId]
      .map((key) => (key === undefined ? undefined : cardByKey.get(key)))
      .find((candidate) => candidate !== undefined && !claimed.has(candidate));
    if (card === undefined) {
      // A call that names a child the feed doesn't have stays a row.
      if (item.taskId === undefined && item.childThreadId === undefined) unmatched.push(index);
      return;
    }
    claimed.add(card);
    shown.add(index);
  });
  for (const index of unmatched) {
    const item = items[index];
    if (item?.kind !== "call") continue;
    const card = cardsByRun.get(item.runId)?.find((candidate) => !claimed.has(candidate));
    if (card === undefined) continue;
    claimed.add(card);
    shown.add(index);
  }
  return shown;
}
