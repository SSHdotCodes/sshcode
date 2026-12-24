// @effect-diagnostics nodeBuiltinImport:off -- A synchronous digest of a short text.
import * as NodeCrypto from "node:crypto";
import { isOrchestrationV2WorkActive, type OrchestrationV2TurnItem } from "@t3tools/contracts";
import { turnItemIsWithdrawnReply } from "@t3tools/client-runtime/state/turn-item-presentation";
import {
  resolveT3McpDispatch,
  resolveT3McpToolId,
  T3_MCP_DISPATCH_TOOL,
} from "@t3tools/shared/t3McpToolPresentation";

/** What the run's checkpoint says. Unknown where none was taken, as in a folder without Git. */
export type RunFiles = "changed" | "unchanged" | "unknown";

/** App tools that only look. Any other app tool starts, sends, asks or changes something. */
const APP_TOOL_LOOKS =
  /^(?:preview_|list_|read_|search_)|^report_progress$|_(?:capabilities|limits|list|preferences|read|runs|screenshot|search|snapshot|status|transfers|wait)$/u;
/** Agents' own tools, and other servers', that start or send something. */
const TOOL_STARTS =
  /^(?:Agent|Task|Workflow|CronCreate|CronDelete|EnterWorktree|Monitor|PushNotification|RemoteTrigger|ScheduleWakeup|SendMessage|SendToProject\w*|spawn_\w+|send_\w+)$|(?:create|merge|open)[_-]?(?:pull|merge)[_-]?request/iu;
/** Shell commands that open or change a pull request, or write Git history without touching a file. */
const COMMAND_STARTS =
  /\b(?:gh\s+pr\s+(?:close|comment|create|edit|merge|ready|reopen|review)|glab\s+mr\s+(?:approve|close|create|merge|note|reopen|update)|git\s+(?:-{1,2}\S+\s+(?:\S+\s+)?)*(?:cherry-pick|commit|merge|push|rebase|revert))(?![\w-])/u;

function onlyLooked(item: OrchestrationV2TurnItem, files: RunFiles): boolean {
  switch (item.type) {
    case "assistant_message":
    case "reasoning":
    case "todo_list":
    case "file_search":
    case "web_search":
    case "compaction":
    case "handoff":
    case "system_notice":
    // A retry the run got past.
    case "error":
    // Its files are in `files`.
    case "checkpoint":
      return true;
    // Someone wrote to the agent while it ran.
    case "user_message":
      return item.scheduledTaskId !== undefined;
    case "file_change":
      return item.status === "failed" || item.status === "cancelled";
    case "command_execution":
      return (
        files === "unchanged" &&
        !isOrchestrationV2WorkActive(item.status) &&
        item.monitor !== true &&
        !COMMAND_STARTS.test(item.input)
      );
    case "dynamic_tool": {
      if (item.toolName === null || isOrchestrationV2WorkActive(item.status)) return false;
      const call = resolveT3McpDispatch(item.toolName, item.input);
      if (call?.lookup === true) return true;
      const appTool = call?.tool ?? resolveT3McpToolId(item.toolName);
      if (appTool !== null) return appTool === T3_MCP_DISPATCH_TOOL || APP_TOOL_LOOKS.test(appTool);
      return files === "unchanged" && !TOOL_STARTS.test(item.toolName);
    }
    // Subagents, new chats, questions, approvals, plans to approve, and whatever comes later.
    default:
      return false;
  }
}

const MONTHS =
  "january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept|sep|oct|nov|dec";
const DAYS =
  "monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tues|tue|wed|thurs|thu|fri|sat|sun";
const DATE_WORDS = new RegExp(
  `\\b(?:${MONTHS}|${DAYS}|today|tonight|yesterday|(?:this\\s+)?(?:morning|afternoon|evening)|noon|midnight)\\b`,
  "gu",
);
const ZONE = "(?:\\s*(?:z|utc|gmt|[ecmp][sd]?t|cest|cet|bst|[+-]\\d{2}:?\\d{2})(?![\\w:]))?";
const HALF_DAY = "\\s*[ap]\\.?m\\b\\.?";
/** 3:05, 3:05:09 PM ET, 3 pm, 2026-12-24T03:05:00Z. Other dates are plain numbers. */
const CLOCK = new RegExp(
  `(?:\\d{4}-\\d{2}-\\d{2}[t\\s]+)?\\d{1,2}:\\d{2}(?::\\d{2}(?:\\.\\d+)?)?(?:${HALF_DAY})?${ZONE}|\\b\\d{1,2}${HALF_DAY}${ZONE}`,
  "gu",
);
const DURATION =
  /\d+(?:[.,]\d+)?\s*(?:milliseconds?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|w)\b/gu;
/** Any other number, but none is not some: "0 failed" and "3 failed" say different things. */
const NUMBER = /\d+(?:[.,]\d+)*(?:st|nd|rd|th)?/gu;

/** A digest that two replies share when they differ only in times, dates, numbers and layout. */
export function replyKey(reply: string): string {
  if (reply.trim() === "") return "";
  const words = reply
    .normalize("NFKC")
    .toLowerCase()
    .replace(CLOCK, " ")
    .replace(DURATION, " ")
    .replace(DATE_WORDS, " ")
    .replace(NUMBER, (number) => (/[1-9]/u.test(number) ? " 1 " : " 0 "))
    .replace(/[\s\p{P}|]+/gu, " ")
    .trim();
  return NodeCrypto.createHash("sha256").update(words).digest("base64url");
}

/**
 * Whether a completed run did nothing but look, and the key of its last words, from what the app
 * recorded. Unsure counts as doing something.
 */
export function readRun(
  items: ReadonlyArray<OrchestrationV2TurnItem>,
  files: RunFiles,
): { readonly onlyLooked: boolean; readonly reply: string } {
  let last: Extract<OrchestrationV2TurnItem, { type: "assistant_message" }> | undefined;
  for (const item of items)
    if (
      item.type === "assistant_message" &&
      !turnItemIsWithdrawnReply(item) &&
      (last === undefined || item.ordinal >= last.ordinal)
    )
      last = item;
  const text = last?.text ?? "";
  return {
    onlyLooked:
      files !== "changed" &&
      items.every((item) => onlyLooked(item, files)) &&
      !last?.attachments?.length &&
      // A reply that ends with a question asked the user something.
      !/\?[\s\p{P}]*$/u.test(text),
    reply: replyKey(text),
  };
}
