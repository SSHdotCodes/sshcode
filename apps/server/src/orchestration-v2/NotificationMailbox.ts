import {
  latestProviderTurnForAttempt,
  type MessageId,
  type NodeId,
  type ThreadId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderFailureClass,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2Subagent,
  type ProviderTurnId,
} from "@t3tools/contracts";
import { providerAccountFailureReason } from "@t3tools/provider-core/server/failure";
import { fromLinkedChat } from "@t3tools/provider-core/server/linkedPeerText";
import { reportLabel, truncateWorkLabel } from "@t3tools/provider-core/server/notification";

import { CREATED_CHAT_FAILURE_MESSAGE_ID_PREFIX } from "./createdChatFailure.ts";
import { SECRET_REQUEST_ANSWER_MESSAGE_ID_PREFIX } from "./secretRequestAnswer.ts";
import { seenLineForLead } from "./SubagentSeen.ts";
import { taskReference } from "./taskReference.ts";

/**
 * A turn can start before the terminal listener releases the preceding wake's claim, or before
 * it marks what the preceding turn carried as read.
 */
export function resultsForNextTurn(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "subagents">,
) {
  const told = new Set(
    projection.runs.flatMap((run) =>
      run.status === "completed" ? (run.carriedTaskIds ?? []) : [],
    ),
  );
  const candidates = projection.subagents.filter(
    (task) =>
      !told.has(task.id) &&
      (task.completionDelivery?.withNextTurn || task.completionDelivery?.state === "claimed"),
  );
  if (!candidates.some((task) => task.completionDelivery?.state === "claimed")) return candidates;
  const failedInputs = new Set(
    projection.runs
      .filter((run) => run.status === "failed" || run.status === "interrupted")
      .map((run) => run.userMessageId),
  );
  const failedClaims = new Set(
    projection.runs.flatMap((run) => {
      const cohort = run.delegatedCompletion;
      return cohort?.disposition === "open" &&
        cohort.delivery &&
        failedInputs.has(cohort.delivery.messageId)
        ? cohort.delivery.taskIds
        : [];
    }),
  );
  return candidates.filter(
    (task) => task.completionDelivery?.withNextTurn || failedClaims.has(task.id),
  );
}

/**
 * The new offer of results whose wake was cut before the lead read them. After a restart
 * that offer is the wake starting over, so no restart continuation may repeat it.
 */
export function reofferedWake(
  cut: Pick<OrchestrationV2ConversationMessage, "id" | "delegatedCompletion"> | null | undefined,
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "delegatedCompletion">>,
) {
  const owned = cut?.delegatedCompletion;
  if (owned === undefined) return undefined;
  const delivery = runs.find((run) => run.id === owned.parentRunId)?.delegatedCompletion?.delivery;
  return delivery != null &&
    delivery.messageId !== cut?.id &&
    delivery.taskIds.some((id) => owned.taskIds.includes(id))
    ? delivery
    : undefined;
}

/** Keep the wake on the message when a queued input or declined steer moves to another run. */
export function threadSendFields(
  input: Pick<
    OrchestrationV2ConversationMessage,
    "senderThreadId" | "senderLabel" | "notifySenderOnCompletion" | "linkedPeer"
  >,
) {
  return {
    ...(input.senderThreadId === undefined ? {} : { senderThreadId: input.senderThreadId }),
    ...(input.senderLabel === undefined ? {} : { senderLabel: input.senderLabel }),
    ...(input.notifySenderOnCompletion && { notifySenderOnCompletion: true }),
    ...(input.linkedPeer === undefined ? {} : { linkedPeer: input.linkedPeer }),
  };
}

/** The wake a chat gets when a message it sent to another chat is answered. */
export const THREAD_SEND_COMPLETION_MESSAGE_ID_PREFIX = "message:thread-send-completion:";

const USER_TASK_PREVIEW_CHARS = 180;
/** Matches task_status's page size so typical single reports arrive whole without an extra round trip. */
export const MAX_WAKE_BYTES = 16_384;
/** Caps the combined size of a multi-subagent completion wake so N reports cannot multiply unboundedly. */
export const MAX_COMBINED_WAKE_BYTES = 24 * 1024;

function continuationHintLine(omitted: number, continuationCall: string): string {
  return `… ${omitted} report bytes omitted. Continue with ${continuationCall}.\n`;
}

/** Clips the wake at a UTF-8 code point boundary and keeps its continuation above the excerpt. */
export function clipCompletionWake(
  header: string,
  report: string,
  continuation: (offset: number) => string,
  maxBytes: number = MAX_WAKE_BYTES,
): string {
  const text = header + report;
  const reportBytes = Buffer.byteLength(report);
  if (reportBytes === 0 || (text.length <= maxBytes && Buffer.byteLength(text) <= maxBytes)) {
    return text;
  }
  const headerBytes = Buffer.byteLength(header);
  const maxOffset = Math.min(report.length, Math.max(0, maxBytes - headerBytes));
  const reportRoom = Math.max(
    0,
    maxBytes -
      headerBytes -
      Buffer.byteLength(continuationHintLine(reportBytes, continuation(maxOffset))),
  );
  const { read } =
    reportRoom > 0 ? new TextEncoder().encodeInto(report, new Uint8Array(reportRoom)) : { read: 0 };
  // task_status pages in UTF-16 code units while the wake cap is in UTF-8 bytes.
  const offset = read;
  const omitted = reportBytes - Buffer.byteLength(report.slice(0, offset));
  return continuationHintLine(omitted, continuation(offset)) + header + report.slice(0, offset);
}

/** Fairly allocates a byte surplus across desired extra budgets (progressive water-filling). */
function distributeWaterFill(desired: ReadonlyArray<number>, total: number): Array<number> {
  const count = desired.length;
  const allocated = Array<number>(count).fill(0);
  if (count === 0 || total <= 0) return allocated;
  const order = desired
    .map((bytes, index) => ({ bytes, index }))
    .toSorted((a, b) => a.bytes - b.bytes);
  let remaining = total;
  for (let i = 0; i < count; i++) {
    const left = count - i;
    const share = Math.floor(remaining / left);
    const entry = order[i]!;
    if (entry.bytes <= share) {
      allocated[entry.index] = entry.bytes;
      remaining -= entry.bytes;
    } else {
      const extra = remaining - share * left;
      for (let j = i; j < count; j++) {
        allocated[order[j]!.index] = share + (j - i < extra ? 1 : 0);
      }
      break;
    }
  }
  return allocated;
}

/**
 * The lead did not write this brief, so the result names who did and what was asked.
 * Empty for the lead's own subagents: their result text is unchanged.
 */
function startedByUserNote(task: Pick<OrchestrationV2Subagent, "createdBy" | "prompt">): string {
  if (task.createdBy !== "user") return "";
  const asked = task.prompt.replace(/\s+/gu, " ").trim();
  const preview =
    asked.length > USER_TASK_PREVIEW_CHARS
      ? `${asked.slice(0, USER_TASK_PREVIEW_CHARS - 1)}…`
      : asked;
  return ` (started by the user, who asked: ${preview})`;
}

type WakeEntry =
  | {
      readonly kind: "fixed";
      readonly reference: string;
      readonly usesTaskOffsetZero: false;
      readonly fullText: string;
      readonly fullBytes: number;
      readonly minText: string;
      readonly minBytes: number;
      readonly compactText: string;
      readonly compactBytes: number;
      readonly minimalText: string;
      readonly minimalBytes: number;
    }
  | {
      readonly kind: "task";
      readonly reference: string;
      readonly usesTaskOffsetZero: boolean;
      readonly header: string;
      readonly report: string;
      readonly continuation: (offset: number) => string;
      readonly fullText: string;
      readonly fullBytes: number;
      readonly minText: string;
      readonly minBytes: number;
      readonly compactText: string;
      readonly compactBytes: number;
      readonly minimalText: string;
      readonly minimalBytes: number;
    };

function wakeReasonForTask(task: Pick<OrchestrationV2Subagent, "status">): string {
  if (task.status === "waiting") return "NEEDS AN ANSWER";
  return task.status === "failed" ? "FAILED" : task.status;
}

function minimalWakeReasonForTask(task: Pick<OrchestrationV2Subagent, "status">): string {
  if (task.status === "waiting") return "NEEDS ANSWER";
  return task.status === "failed" ? "FAILED" : task.status;
}

const PARTIAL_WORK = "Partial work: ";
const FAILED_TASK_HINT = "Continue this subagent with t3_thread_send.";
const BLOCKED_ACCOUNT_HINT = "Fix access or switch before t3_thread_send.";

export function delegatedFailureHandoff(
  failure: string,
  lastAssistantMessage?: string,
  failureClass?: OrchestrationV2ProviderFailureClass,
): string {
  const hint =
    failureClass !== undefined && providerAccountFailureReason(failureClass) !== undefined
      ? BLOCKED_ACCOUNT_HINT
      : FAILED_TASK_HINT;
  const draft = lastAssistantMessage?.trim();
  // A reason of ordinary length takes its room from the excerpt, so the whole stays as short.
  const room = 1500 - Math.min(failure.length, 300);
  const excerpt =
    draft && draft.length > room
      ? `${draft.slice(0, room - 1).replace(/[\uD800-\uDBFF]$/u, "")}…`
      : draft;
  return [failure, ...(excerpt ? [`${PARTIAL_WORK}${excerpt}`] : []), hint].join("\n\n");
}

/** What a `delegatedFailureHandoff` said, or undefined for any other text. */
export function readDelegatedFailureHandoff(
  text: string,
): { readonly failure: string; readonly hasPartialWork: boolean } | undefined {
  const end = Math.max(
    text.lastIndexOf(`\n\n${FAILED_TASK_HINT}`),
    text.lastIndexOf(`\n\n${BLOCKED_ACCOUNT_HINT}`),
  );
  if (end === -1) return undefined;
  const draft = text.indexOf(`\n\n${PARTIAL_WORK}`);
  const hasPartialWork = draft !== -1 && draft < end;
  return { failure: text.slice(0, hasPartialWork ? draft : end), hasPartialWork };
}

/**
 * A subagent as its lead knows it: what it was asked to do, then the id its tools take. The id
 * alone says nothing to a lead with forty of them whose own calls were compacted away.
 */
export function subagentName(task: Pick<OrchestrationV2Subagent, "id" | "title" | "prompt">) {
  const title = subagentLabel(task);
  const id = taskReference(task.id);
  return title === undefined ? `Subagent ${id}` : `Subagent "${title}" (${id})`;
}

/** The title an agent reads for a subagent, short enough to repeat in every list. */
export function subagentLabel(task: Pick<OrchestrationV2Subagent, "title" | "prompt">) {
  const label = reportLabel(task.title?.trim() || task.prompt);
  return label === undefined ? undefined : truncateWorkLabel(label.replaceAll('"', "'"), 60);
}

/** What a lead reads when a subagent begins to wait for a usage limit's reset. */
export function delegatedLimitNotice(
  task: Pick<OrchestrationV2Subagent, "id" | "title" | "prompt">,
  childThreadId: ThreadId,
  pause: NonNullable<OrchestrationV2Subagent["usageLimitPause"]>,
) {
  const label = subagentLabel(task);
  return {
    text: `${subagentName(task)}: ${pause.planName} is out of usage until ${pause.resetAt}. Subagents on it go on by themselves after that.`,
    notification: {
      source: { kind: "delegated_task" as const, taskIds: [task.id], childThreadId },
      outcome: "updated" as const,
      summary: `Delegated task${label === undefined ? "" : ` "${label}"`} is out of usage`,
    },
  };
}

/** What a lead reads when delegated tasks finish: per task, a header, the app's facts, the report. */
export function delegatedCompletionWakeDetail(
  taskIds: ReadonlyArray<string>,
  tasks: ReadonlyArray<OrchestrationV2Subagent>,
  boardNote?: (leadId: ThreadId, taskId: NodeId) => string,
): string {
  const uniqueTaskIds = [...new Set(taskIds)];
  if (uniqueTaskIds.length === 0) return "";
  const tasksById = new Map<string, OrchestrationV2Subagent>();
  for (const task of tasks) {
    if (!tasksById.has(task.id)) tasksById.set(task.id, task);
  }
  const entries: ReadonlyArray<WakeEntry> = uniqueTaskIds.map((id) => {
    const task = tasksById.get(id);
    const reference = taskReference(id);
    // A chat can have subagents off, and task_status with them, while the user starts one
    // there: its own chat is readable either way.
    const childChat = task?.createdBy === "user" ? task.childThreadId : null;
    const taskRead = (offset?: number) =>
      `task_status({taskId:${JSON.stringify(reference)}${offset === undefined ? "" : `,summaryOffset:${offset}`}})`;
    const read =
      childChat == null ? taskRead() : `t3_thread_read({threadId:${JSON.stringify(childChat)}})`;
    if (task === undefined) {
      const fullText = `Subagent ${reference} finished. Read ${read}.`;
      const fullBytes = Buffer.byteLength(fullText);
      const minimalCandidate = `${reference}: ${read}`;
      const minimalText =
        Buffer.byteLength(minimalCandidate) < fullBytes ? minimalCandidate : fullText;
      return {
        kind: "fixed",
        reference,
        usesTaskOffsetZero: false,
        fullText,
        fullBytes,
        minText: fullText,
        minBytes: fullBytes,
        compactText: fullText,
        compactBytes: fullBytes,
        minimalText,
        minimalBytes: Buffer.byteLength(minimalText),
      };
    }
    const board = boardNote?.(task.threadId, task.id) ?? "";
    const name = subagentName(task);
    const header = `${name} ${wakeReasonForTask(task)} (${task.providerInstanceId}/${task.model ?? "default"})${startedByUserNote(task)}${task.seen === undefined ? "" : `\n${seenLineForLead(task.seen)}`}${board === "" ? "" : `\n${board}`}\n`;
    const report = task.result ?? `No result text. Read ${read}.`;
    const continuation = (offset: number) =>
      childChat == null && task.result != null ? taskRead(offset) : read;
    const fullText = header + report;
    const fullBytes = Buffer.byteLength(fullText);
    const reportBytes = Buffer.byteLength(report);
    const clippedZero =
      reportBytes === 0 ? header : continuationHintLine(reportBytes, continuation(0)) + header;
    const minText = fullBytes <= Buffer.byteLength(clippedZero) ? fullText : clippedZero;
    const minBytes = Buffer.byteLength(minText);
    const compactCandidate =
      task.result != null && reportBytes > 0
        ? `${name} ${wakeReasonForTask(task)} (${reportBytes} B omitted). Continue with ${continuation(0)}.`
        : `${name} ${wakeReasonForTask(task)}. Read ${read}.`;
    const compactText = Buffer.byteLength(compactCandidate) < minBytes ? compactCandidate : minText;
    const compactBytes = Buffer.byteLength(compactText);
    const minimalCandidate = `${reference} ${minimalWakeReasonForTask(task)}: ${continuation(0)}`;
    const minimalText =
      Buffer.byteLength(minimalCandidate) < compactBytes ? minimalCandidate : compactText;
    const minimalBytes = Buffer.byteLength(minimalText);
    return {
      kind: "task",
      reference,
      usesTaskOffsetZero: childChat == null && task.result != null && reportBytes > 0,
      header,
      report,
      continuation,
      fullText,
      fullBytes,
      minText,
      minBytes,
      compactText,
      compactBytes,
      minimalText,
      minimalBytes,
    };
  });

  const maxTotalBytes = entries.length === 1 ? MAX_WAKE_BYTES : MAX_COMBINED_WAKE_BYTES;
  const doubleSep = 2 * (entries.length - 1);
  const sumMinBytes = entries.reduce((sum, entry) => sum + entry.minBytes, 0);

  // Tier 0: reserve every child's mandatory header + continuation first, then water-fill reports.
  if (sumMinBytes + doubleSep <= maxTotalBytes) {
    const surplus = maxTotalBytes - doubleSep - sumMinBytes;
    const extraDesired = entries.map((entry) =>
      Math.max(0, Math.min(entry.fullBytes, MAX_WAKE_BYTES) - entry.minBytes),
    );
    const extraAllocated = distributeWaterFill(extraDesired, surplus);
    return entries
      .map((entry, index) => {
        if (entry.kind === "fixed") return entry.fullText;
        const budget = entry.minBytes + extraAllocated[index]!;
        return budget >= entry.fullBytes
          ? entry.fullText
          : clipCompletionWake(entry.header, entry.report, entry.continuation, budget);
      })
      .join("\n\n");
  }

  // Tier 1: full headers exceed the combined cap even at zero excerpt; compact overflow children
  // while keeping every child's task ID and continuation offset inside MAX_COMBINED_WAKE_BYTES.
  const sumCompactBytes = entries.reduce((sum, entry) => sum + entry.compactBytes, 0);
  if (sumCompactBytes + doubleSep <= maxTotalBytes) {
    const rendered = entries.map((entry) => entry.compactText);
    let used = sumCompactBytes + doubleSep;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      const delta = entry.minBytes - entry.compactBytes;
      if (used + delta <= maxTotalBytes) {
        rendered[i] = entry.minText;
        used += delta;
      }
    }
    return rendered.join("\n\n");
  }

  // Tier 2: very high fan-out; one compact continuation line per child.
  const singleSep = entries.length - 1;
  const sumMinimalBytes = entries.reduce((sum, entry) => sum + entry.minimalBytes, 0);
  if (sumMinimalBytes + singleSep <= maxTotalBytes) {
    const rendered = entries.map((entry) => entry.minimalText);
    let used = sumMinimalBytes + singleSep;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      const delta = entry.compactBytes - entry.minimalBytes;
      if (used + delta <= maxTotalBytes) {
        rendered[i] = entry.compactText;
        used += delta;
      }
    }
    return rendered.join("\n");
  }

  // Tier 3: extreme fan-out; group agent-started summaryOffset:0 continuations onto one line.
  const kept: string[] = [];
  const grouped: WakeEntry[] = [];
  const build = () => {
    const lines = [...kept];
    if (grouped.length > 0) {
      lines.push(
        `Additional subagents (continue with task_status({taskId:<id>,summaryOffset:0})): ${grouped.map((entry) => entry.reference).join(", ")}.`,
      );
    }
    return lines.join("\n");
  };
  for (const entry of entries) {
    if (entry.usesTaskOffsetZero) grouped.push(entry);
    else kept.push(entry.minimalText);
  }
  // Upgrade grouped children back to individual lines from the front while room remains.
  let promoted = 0;
  while (grouped.length > 0) {
    const entry = grouped.shift()!;
    kept.splice(promoted, 0, entry.minimalText);
    if (Buffer.byteLength(build()) > maxTotalBytes) {
      kept.splice(promoted, 1);
      grouped.unshift(entry);
      break;
    }
    promoted++;
  }
  return build();
}

/**
 * The provider began this turn itself, so its prompt text never reaches the model: anything
 * added to it would be lost, and has to wait for the next prompt.
 */
export function isProviderStartedTurn(
  message: Pick<OrchestrationV2ConversationMessage, "createdBy" | "creationSource">,
): boolean {
  return message.createdBy === "agent" && message.creationSource === "provider";
}

/** A wake attaches to output held in provider memory, which Stop or process loss discards. */
export function isBufferedProviderNotification(
  message: Pick<
    OrchestrationV2ConversationMessage,
    "createdBy" | "creationSource" | "notification" | "delegatedCompletion"
  >,
): boolean {
  return (
    isProviderStartedTurn(message) &&
    message.notification !== undefined &&
    message.delegatedCompletion === undefined
  );
}

/**
 * A wake the server wrote for the agent itself: a monitor's report, a child's
 * result or another server notification. It is news for the agent, not a
 * message the user queued, so a restart must not leave it waiting on the user.
 */
export function isAutomaticWakeMessage(
  message: Pick<
    OrchestrationV2ConversationMessage,
    "createdBy" | "creationSource" | "notification" | "delegatedCompletion"
  >,
): boolean {
  return (
    message.createdBy === "agent" &&
    message.creationSource === "server" &&
    (message.notification !== undefined || message.delegatedCompletion !== undefined)
  );
}

/**
 * How much of a prompt that ends in `projectedText` asks for something now. News for the agent and
 * words of a linked chat can name a skill, but only the owner's chats ask for one to run.
 */
export function requestLength(
  message: Parameters<typeof isAutomaticWakeMessage>[0] & Parameters<typeof fromLinkedChat>[0],
  projectedText: string,
): number {
  return isAutomaticWakeMessage(message) || fromLinkedChat(message) ? 0 : projectedText.length;
}

/**
 * Server news that joins the chat's running turn instead of starting a turn of its own: monitor
 * output, a subagent's question or result, an answer from a chat this one messaged, a created
 * chat's failure, and a secret the user just saved or declined. A result the chat waited for
 * itself (`settled_only`) is not news to the turn that waited.
 */
export function joinsLiveTurn(
  message: Pick<
    OrchestrationV2ConversationMessage,
    "id" | "createdBy" | "creationSource" | "notification" | "delegatedCompletion"
  >,
  subagents: ReadonlyArray<Pick<OrchestrationV2Subagent, "id" | "completionWake">>,
): boolean {
  if (message.createdBy !== "agent" || message.creationSource !== "server") return false;
  if (message.delegatedCompletion !== undefined) {
    return message.delegatedCompletion.taskIds.every(
      (id) => subagents.find((task) => task.id === id)?.completionWake === "always",
    );
  }
  const kind = message.notification?.source.kind;
  return (
    kind === "monitor" ||
    kind === "delegated_task" ||
    (kind !== undefined &&
      [
        THREAD_SEND_COMPLETION_MESSAGE_ID_PREFIX,
        CREATED_CHAT_FAILURE_MESSAGE_ID_PREFIX,
        SECRET_REQUEST_ANSWER_MESSAGE_ID_PREFIX,
      ].some((prefix) => message.id.startsWith(prefix)))
  );
}

/**
 * A message another chat's agent sent through `t3_thread_send` or `delegate_task`, such as a
 * parent's follow-up to its child. The sender waits on it, so a restart must not hold it for the
 * user either: a held follow-up never runs and its parent shows the child as working forever.
 */
export function isAgentSentMessage(
  message: Pick<
    OrchestrationV2ConversationMessage,
    "id" | "createdBy" | "creationSource" | "senderThreadId" | "senderLabel"
  >,
): boolean {
  return (
    message.createdBy === "agent" &&
    message.creationSource === "mcp" &&
    (message.senderThreadId !== undefined ||
      message.senderLabel !== undefined ||
      // A batch from different siblings has no single sender.
      message.id.startsWith("message:held-subagent-updates:"))
  );
}

/** Server-local generation in an app-owned monitor's message ID; no new persisted fields. */
export function appOwnedMonitorGeneration(
  message: Pick<
    OrchestrationV2ConversationMessage,
    "id" | "createdBy" | "creationSource" | "notification"
  >,
): number | undefined {
  if (
    message.createdBy !== "agent" ||
    message.creationSource !== "server" ||
    message.notification?.source.kind !== "monitor"
  )
    return undefined;
  const match = /^message:monitor:(\d+):/.exec(message.id);
  return match === null ? undefined : Number(match[1]);
}

/**
 * A persisted steer without an acceptance receipt can be retried as a continuation.
 * Delivery is at least once: provider acceptance and our receipt cannot commit
 * atomically. Reusing the message ID keeps recovery from duplicating timeline items.
 */
export function isUndeliveredMailboxSteer(
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "runs" | "providerTurns">,
  messageId: MessageId,
  refusedTurnId?: ProviderTurnId,
): boolean {
  const message = projection.messages.find((candidate) => candidate.id === messageId);
  if (message?.delegatedCompletion === undefined) return false;
  const run = projection.runs.find((candidate) => candidate.id === message.runId);
  const turn =
    run === undefined
      ? undefined
      : latestProviderTurnForAttempt(projection.providerTurns, run.activeAttemptId);
  return (
    run !== undefined &&
    run.userMessageId !== message.id &&
    (["completed", "failed", "interrupted", "cancelled", "rolled_back"].includes(run.status) ||
      // A turn ends a moment before its run does. What it had not taken by then never reached it.
      (turn !== undefined && turn.status !== "pending" && turn.status !== "running") ||
      // The turn refused the steer, so the message never reached it.
      (refusedTurnId !== undefined && turn?.id === refusedTurnId))
  );
}
