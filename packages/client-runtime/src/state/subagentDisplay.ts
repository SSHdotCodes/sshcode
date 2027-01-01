import { formatComingTime, localDateTimeFormatter } from "@t3tools/shared/dayTime";
import {
  type ModelSelection,
  type OrchestrationV2Subagent,
  type OrchestrationV2UsageLimitPause,
  type OrchestrationV2TurnItemStatus,
  type OrchestrationV2ThreadShell,
  type OrchestrationProjectShell,
  SECRET_REQUEST_TURN_ITEM_ID_PREFIX,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { subagentWaitsOn } from "@t3tools/shared/agentAwareness";
import {
  quietTurnLabel,
  quietTurnSince,
  subagentBackgroundWaitLabel,
  turnWait,
} from "@t3tools/shared/chatControls";
import { formatModelSlugName, resolveSelectableModel } from "@t3tools/shared/model";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { shownRunStatus } from "@t3tools/shared/orchestrationV2ThreadError";
import { fileBasename } from "@t3tools/shared/path";
import * as DateTime from "effect/DateTime";
import { composerModelName, effortChoiceLabel } from "../composerModelDisplay.ts";
import {
  connectionWorkLabel,
  connectionWorkStatus,
  type EnvironmentConnectionPhase,
} from "../connection/presentation.ts";
import { agentExit } from "./providerErrorPresentation.ts";
import { providerRetryLabel, type ClockTimeFormatter } from "./providerErrorPresentation.ts";
import { reportedStepText, silentStep } from "./sessionBoxes.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { isActiveSubagentStatus, isTerminalSubagentStatus } from "./subagentRuntime.ts";
import { presentBackgroundWaitInThreadRow } from "./threadExecution.ts";

export type SubagentSpeed = "fast" | "ultrafast";

export const SUBAGENT_SPEED_LABELS: Readonly<Record<SubagentSpeed, string>> = {
  fast: "Fast",
  ultrafast: "Ultrafast",
};

/** The faster speed a subagent was started at: Codex's service tier, Claude's fast mode or an ACP Speed. */
export function subagentSpeed(
  selection: Pick<ModelSelection, "options"> | null | undefined,
): SubagentSpeed | null {
  for (const option of selection?.options ?? []) {
    if (option.id === "fastMode" && option.value === true) return "fast";
    // An ACP agent's Speed (Devin's Lightning on SWE models).
    if (option.id === "speed" && option.value === "fast") return "fast";
    if (option.id !== "serviceTier") continue;
    // Codex calls its Fast tier "priority".
    if (option.value === "priority" || option.value === "fast") return "fast";
    if (option.value === "ultrafast") return "ultrafast";
  }
  return null;
}

/** The Ultrafast mark's two bolts (24×24, the back one faded), shared by the Mac and the phone. */
export const ULTRAFAST_BOLTS = {
  back: "m17 2-10 12h7l-1 8 10-12h-7l1-8Z",
  front: "m11 2-10 12h7l-1 8 10-12h-7l1-8Z",
} as const;

const LOCAL_CLOCK = localDateTimeFormatter(undefined, {
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});

const resumeClock = (
  pause: OrchestrationV2UsageLimitPause,
  formatClockTime?: ClockTimeFormatter,
) => {
  const at = Date.parse(pause.resetAt);
  // A weekly limit can be days away.
  // @effect-diagnostics-next-line globalDate:off -- Only names the day, so it needs no ticking clock.
  return formatComingTime(at, Date.now(), formatClockTime ?? LOCAL_CLOCK.format);
};

export function subagentUsageLimitStatusLine(
  pause: OrchestrationV2UsageLimitPause,
  formatClockTime?: ClockTimeFormatter,
): string {
  return `Paused · ${pause.planName} limit · resumes ${resumeClock(pause, formatClockTime)}`;
}

/** "4 paused until 5:35 AM": how many a usage limit holds, and when the first goes on. */
export function pausedSubagentsLine(
  pauses: ReadonlyArray<OrchestrationV2UsageLimitPause>,
  noun = "",
  formatClockTime?: ClockTimeFormatter,
): string | null {
  const [first, ...rest] = pauses;
  if (first === undefined) return null;
  const next = rest.reduce(
    (a, b) => (Date.parse(b.resetAt) < Date.parse(a.resetAt) ? b : a),
    first,
  );
  return `${pauses.length}${noun && ` ${noun}${rest.length > 0 ? "s" : ""}`} paused until ${resumeClock(next, formatClockTime)}`;
}

/** Sibling cards from one burst fold under one row from this many; fewer stay as cards. */
export const SUBAGENT_GROUP_MIN_SIZE = 3;

/** What a group member is doing now, as its group row counts it. */
export type SubagentGroupState =
  | "needs-you"
  | "working"
  | "done"
  | "failed"
  | "stopped"
  | "idle"
  | "paused";

/** Losing sight of a computer changes the count, not the task's state or its result links. */
type GroupCount = SubagentGroupState | "unreachable";

/** The order a reader scans a group: what waits on the owner, what still runs, then outcomes. */
const SUBAGENT_GROUP_STATES: ReadonlyArray<GroupCount> = [
  "needs-you",
  "working",
  "unreachable",
  "paused",
  "done",
  "failed",
  "stopped",
  "idle",
];

const SUBAGENT_STATUS_LABELS: Readonly<Record<OrchestrationV2TurnItemStatus, string>> = {
  pending: "Queued",
  running: "Running",
  waiting: "Waiting",
  idle: "Idle · resumable",
  completed: "Finished",
  failed: "Failed",
  cancelled: "Stopped",
  interrupted: "Stopped",
};

/** The word on a subagent's card. Research says what it does while it works and when it is done. */
export function subagentStatusLabel(
  status: OrchestrationV2TurnItemStatus,
  research = false,
): string {
  if (research && isActiveSubagentStatus(status)) return "Researching…";
  if (research && status === "completed") return "Research done";
  return SUBAGENT_STATUS_LABELS[status];
}

/** In-flight states all count as working, the way the agents panel does; waiting on the owner outranks them. */
export function subagentGroupState(
  status: OrchestrationV2TurnItemStatus,
  needsYou = false,
  usageLimitPause?: OrchestrationV2UsageLimitPause,
): SubagentGroupState {
  if (usageLimitPause !== undefined) return "paused";
  if (needsYou) return "needs-you";
  if (status === "pending" || status === "running" || status === "waiting") return "working";
  if (status === "completed") return "done";
  if (status === "failed") return "failed";
  if (status === "idle") return "idle";
  return "stopped";
}

/** A folded group still shows these members' own cards, so their links and controls stay one tap away. */
export function subagentGroupKeepsShown(state: SubagentGroupState): boolean {
  return state === "needs-you" || state === "failed" || state === "paused";
}

/**
 * Counts a group by each member's current state, in reading order, leaving out
 * states nobody is in. `label` joins them: "1 needs you · 2 working · 6 done".
 */
export function summarizeSubagentGroup(
  members: ReadonlyArray<{ readonly state: SubagentGroupState; readonly away?: boolean }>,
) {
  const tally: Record<GroupCount, number> = {
    "needs-you": 0,
    working: 0,
    unreachable: 0,
    paused: 0,
    done: 0,
    failed: 0,
    stopped: 0,
    idle: 0,
  };
  for (const { state, away } of members)
    tally[away && state === "working" ? "unreachable" : state] += 1;
  const counts = SUBAGENT_GROUP_STATES.flatMap((state) => {
    const count = tally[state];
    if (count === 0) return [];
    const word = state === "needs-you" ? (count === 1 ? "needs you" : "need you") : state;
    return [{ state, count, label: `${count} ${word}` }];
  });
  return { tally, counts, label: counts.map(({ label }) => label).join(" · ") };
}

/**
 * Subagent chats waiting on the owner, keyed so a group member matches by its
 * own chat or by the chat of a subagent it started. Takes the parent chat's
 * child inputs, which list only chats that ask.
 */
export function subagentChatsNeedingYou(
  inputs: ReadonlyArray<{
    readonly id: string;
    readonly lineage: { readonly parentThreadId: string | null };
  }>,
): ReadonlySet<string> {
  const chats = new Set<string>();
  for (const { id, lineage } of inputs) {
    chats.add(id);
    if (lineage.parentThreadId !== null) chats.add(lineage.parentThreadId);
  }
  return chats;
}

/** What a subagent says while its lead, not the user, has its question. */
export const SUBAGENT_WAITS_ON_LEAD = "Waiting for the lead’s answer";

const TRAILING_JOINERS = new Set([
  "a",
  "an",
  "and",
  "at",
  "by",
  "for",
  "from",
  "in",
  "of",
  "on",
  "the",
  "to",
  "with",
]);

/**
 * The leading words every member's title shares, such as "Review" for "Review
 * auth" and "Review: billing", so a folded row says what the team is doing.
 * Null when the titles share nothing more specific than "Subagent".
 */
export function subagentGroupName(titles: ReadonlyArray<string>): string | null {
  const words = titles.map((title) => title.trim().split(/\s+/u));
  const first = words[0];
  if (first === undefined) return null;
  let shared = 0;
  while (
    shared < first.length &&
    words.every((other) => other[shared]?.toLowerCase() === first[shared]!.toLowerCase())
  )
    shared += 1;
  const kept = first.slice(0, shared);
  // "Review: auth" and "Review: billing" share "Review:", and "Fix bug in" reads as "Fix bug".
  while (kept.length > 0) {
    const last = kept[kept.length - 1]!.replace(/[\p{P}\p{S}]+$/u, "");
    if (last === "" || TRAILING_JOINERS.has(last.toLowerCase())) kept.pop();
    else {
      kept[kept.length - 1] = last;
      break;
    }
  }
  const name = kept.join(" ");
  return name === "" || /^subagents?$/iu.test(name) ? null : name;
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/**
 * What the app saw a finished subagent do, for its card's meta line: commands, the last check,
 * files and commits. Time is left out because the card already shows it. Null when nothing was seen.
 */
export function subagentSeenLine(agent: Pick<OrchestrationV2Subagent, "seen">): string | null {
  const seen = agent.seen;
  if (seen === undefined) return null;
  // Command counts stay with the lead: failed greps and probes are ordinary work, not news.
  const parts = [
    seen.check?.passed === undefined ? null : seen.check.passed ? "checks passed" : "checks failed",
    seen.files === undefined ? null : plural(seen.files, "file"),
    seen.commits === undefined ? null : plural(seen.commits.length, "commit"),
  ].filter((part): part is string => part !== null);
  return parts.length === 0 ? null : parts.join(" · ");
}

/** Formats Codex task paths for display while leaving provider identity untouched. */
export function formatSubagentDisplayTitle(title: string): string {
  const displayTitle = title.replace(/^Subagent:\s*/i, "");
  const path = /^\/root\/(?:[^/]+\/)*([^/]+)\/?$/u.exec(displayTitle);
  if (path === null) return displayTitle;

  const name = path[1]!.replace(/[_\s]+/gu, " ").trim();
  return name.replace(/(^|\s)\S/gu, (letter) => letter.toUpperCase()) || displayTitle;
}

// A trailing effort word in a model's catalog name ("SWE-2.1 Medium").
const TRAILING_EFFORT_WORD = /\s+(?:minimal|low|medium|high|x-?high|extra high|max|ultra)$/iu;

/**
 * A catalog name that ends in an effort the run overrides names the effort it runs at:
 * Devin lists SWE-2.1 as "SWE-2.1 Medium" while a subagent asked for High thinking runs High.
 */
function nameWithChosenEffort(
  name: string,
  catalogModel: Pick<ServerProviderModel, "capabilities"> | undefined,
  options: ReadonlyArray<{ readonly id: string; readonly value: unknown }> | undefined,
): string {
  if (!TRAILING_EFFORT_WORD.test(name) || options === undefined) return name;
  for (const descriptor of catalogModel?.capabilities?.optionDescriptors ?? []) {
    if (descriptor.type !== "select" || descriptor.role !== "reasoning") continue;
    const chosen = options.find((option) => option.id === descriptor.id)?.value;
    const choice = descriptor.options.find((option) => option.id === chosen);
    if (choice !== undefined)
      return name.replace(TRAILING_EFFORT_WORD, ` ${effortChoiceLabel(choice)}`);
  }
  return name;
}

/** Match desktop's model resolution and show only changes from the parent's workspace. */
export function resolveSubagentMetadata(input: {
  readonly model: string | null;
  /** The run's own option choices, so a name with a built-in effort shows the effort it uses. */
  readonly modelOptions?:
    | ReadonlyArray<{ readonly id: string; readonly value: unknown }>
    | undefined;
  readonly provider?: Pick<ServerProvider, "driver" | "models"> | null | undefined;
  readonly parentThread?:
    | Pick<OrchestrationV2ThreadShell, "projectId" | "worktreePath">
    | null
    | undefined;
  readonly childThread?:
    | Pick<OrchestrationV2ThreadShell, "branch" | "worktreePath">
    | null
    | undefined;
  readonly parentProject?: Pick<OrchestrationProjectShell, "workspaceRoot"> | null | undefined;
  readonly childProject?:
    | Pick<OrchestrationProjectShell, "id" | "title" | "workspaceRoot">
    | null
    | undefined;
}) {
  const model = input.model?.trim();
  const slug = input.provider
    ? resolveSelectableModel(input.provider.driver, model, input.provider.models)
    : model;
  const catalogModel = input.provider?.models.find((candidate) => candidate.slug === slug);
  const reportedLabel = catalogModel
    ? nameWithChosenEffort(
        // The row shows the provider's logo, so the name drops the maker as the composer does.
        composerModelName(catalogModel),
        catalogModel,
        input.modelOptions,
      )
    : model
      ? formatModelSlugName(model)
      : "Not reported";
  const qualifier = catalogModel?.subProvider?.trim();
  const withoutQualifier = qualifier
    ? reportedLabel
        .replace(
          new RegExp(
            `^${qualifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\s*[.:/-]\\s*|\\s+)`,
            "iu",
          ),
          "",
        )
        .trim()
    : reportedLabel;
  // A version is no name: "Step 5 Flash" stays whole, never "5 Flash". "MiniMax M4" reads "M4".
  const modelLabel =
    withoutQualifier && !/^v?\d/iu.test(withoutQualifier) ? withoutQualifier : reportedLabel;
  const parentWorkspace = input.parentThread?.worktreePath ?? input.parentProject?.workspaceRoot;
  const childWorkspace = input.childThread?.worktreePath ?? input.childProject?.workspaceRoot;
  const workspace = [
    ...(input.parentThread &&
    input.childProject &&
    input.childProject.id !== input.parentThread.projectId
      ? [{ label: "Project", value: input.childProject.title }]
      : []),
    ...(parentWorkspace && childWorkspace && parentWorkspace !== childWorkspace
      ? [
          {
            label: input.childThread?.branch
              ? "Branch"
              : input.childThread?.worktreePath
                ? "Worktree"
                : "Workspace",
            value: input.childThread?.branch ?? fileBasename(childWorkspace),
          },
        ]
      : []),
  ];
  return { modelLabel, workspace };
}

/** A failed task's result ends with this next step for its lead agent; people never need it. */
const withoutLeadInstruction = (detail: string) =>
  detail
    .replace(
      /(?:Continue this subagent with|Fix access or switch before) t3_thread_send\.\s*$/u,
      "",
    )
    .trimEnd();

/** Live work leads with progress; settled work leads with its result. */
export function subagentDetailPreview(input: {
  readonly status: OrchestrationV2TurnItemStatus;
  readonly result?: string | null | undefined;
  readonly progress?: string | null | undefined;
}): string | null {
  const terminal = isTerminalSubagentStatus(input.status);
  const preferred = terminal ? input.result : input.progress;
  const fallback = terminal ? input.progress : input.result;
  const detail = preferred?.trimStart() || fallback?.trimStart() || "";
  if (NO_REPORT.test(detail)) return "Finished without a report";
  // A report can be long; what a row or a hover card shows of it is near the top.
  const text = subagentCardDetail(detail.slice(0, 4_000), input.status);
  return text !== null && text.length > 280 ? `${text.slice(0, 280).trimEnd()}…` : text;
}

/** How its program ended, in plain words; what it said last can follow. */
const withoutExitStatus = (detail: string) => {
  const [reason = "", ...said] = detail.split("\n\n");
  const exit = agentExit(reason.trim());
  return exit === null ? detail : [exit, ...said].join("\n\n");
};

/** A finished subagent's report is its own words, also when they tell how another agent ended. */
export function subagentCardDetail(
  detail: string | null | undefined,
  status?: OrchestrationV2TurnItemStatus,
): string | null {
  if (!detail || /^Child task ended with status\b/i.test(detail)) return null;
  const words = withoutLeadInstruction(detail);
  return (
    (status === "completed" ? words : withoutExitStatus(words))
      // Brackets that are no link are matched and kept whole: retrying from each `[` is quadratic.
      .replace(
        /!?\[([^\]]+)(?:$|\](\((?:\\.|[^\\()]|\((?:\\.|[^\\()])*\))*\))?)/g,
        (match, label: string, destination?: string) => (destination === undefined ? match : label),
      )
      .replace(/`/g, "")
      .replace(/\*\*(?=\S)(.+?)\*\*/g, "$1")
      .replace(/^[ \t]*(?:[-*]|#{1,6})[ \t]+/gm, "")
      .replace(/\s+/g, " ")
      .trim() || null
  );
}

/** A failed task's detail ends with what the subagent said last; the reason alone fits one line. */
const withoutLastWords = (detail: string) =>
  detail.replace(/\s*Last assistant message before the run failed:[\s\S]*$/u, "");

// A line that only names what follows: "## Result", "**Verdict**", "Final report:".
const REPORT_LABEL_LINE = /^(?:#{1,6}\s.*|\*\*[^*]{1,60}\*\*:?|[\p{L}\d ]{1,40}:)$/u;

// The server's words for a run that ended without a reply (`EMPTY_CHILD_RESULT_TEXT`).
const NO_REPORT = /^Child task completed without an assistant result\b/u;

/** The saved report with its original line breaks, excluding the server's stand-ins. */
export function subagentReportText(result: string | null): string | null {
  if (!result || NO_REPORT.test(result) || /^Child task ended with status\b/i.test(result))
    return null;
  return withoutLeadInstruction(result) || null;
}

/**
 * What came of a finished subagent, in one plain line: the first sentence or two of its report,
 * past any heading, table or code above it. A failed one gives its reason.
 */
export function subagentResultLine(
  result: string | null | undefined,
  status?: OrchestrationV2TurnItemStatus,
): string | null {
  if (!result) return null;
  if (NO_REPORT.test(result)) return "Finished without a report";
  let fenced = false;
  const opening: string[] = [];
  // A report can be long and a list draws many of them; its opening is near the top.
  const top = withoutLastWords(withoutLeadInstruction(result.slice(0, 4_000)));
  for (const raw of top.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("```")) {
      fenced = !fenced;
      continue;
    }
    if (fenced || line.startsWith("|") || /^[-*_]{3,}$/u.test(line)) continue;
    if (line === "") {
      if (opening.length > 0) break;
      continue;
    }
    if (opening.length === 0 && REPORT_LABEL_LINE.test(line)) continue;
    opening.push(line);
  }
  const line = subagentCardDetail(opening.length > 0 ? opening.join("\n") : top, status);
  return line !== null && line.length > 280 ? `${line.slice(0, 280).trimEnd()}…` : line;
}

/** What came of a subagent that ended, as its card says it; null while it works or left nothing. */
export function subagentOutcome(input: {
  readonly status: OrchestrationV2TurnItemStatus;
  readonly progress?: string | null | undefined;
  readonly result?: string | null | undefined;
}): string | null {
  return isTerminalSubagentStatus(input.status)
    ? (subagentResultLine(input.result?.trim(), input.status) ??
        subagentCardDetail(input.progress?.trim(), input.status))
    : null;
}

/**
 * What a working subagent is doing, in one line: its own latest words in this run, or the kind
 * of step it is on while it has said nothing. The words change every minute or so where the step
 * changes every few seconds, so a list of many stays still enough to read.
 */
export function subagentActivityLine(
  shell: Pick<OrchestrationV2ThreadShell, "currentStep" | "replyPreview"> | null | undefined,
): string | null {
  const words = shell?.replyPreview?.trim();
  if (words) return words;
  return shell?.currentStep ? reportedStepText(shell.currentStep) : null;
}

/**
 * What an unfinished subagent waits on: its lead's answer, or after its own turn the work it left
 * running ("Waiting on 2 subagents", "Waiting on a timer · 4:30 AM"). Null while it works.
 */
export function subagentWaitLine(
  child: Pick<EnvironmentThreadShell, "source" | "runtime" | "longRunningWork">,
): string | null {
  if (subagentWaitsOn(child.source) === "lead") return SUBAGENT_WAITS_ON_LEAD;
  const counted = subagentBackgroundWaitLabel({
    runtimeStatus: child.runtime?.status ?? null,
    longRunningWork: child.longRunningWork,
  });
  if (counted === null) return null;
  return presentBackgroundWaitInThreadRow(child.source.pendingBackgroundTasks ?? []) ?? counted;
}

/**
 * What a working subagent is at while its latest words are old: a long silent step, another try
 * soon, or nothing at all ("Quiet 22m"). Null while its words still say enough.
 */
export function subagentSilence(
  shell: OrchestrationV2ThreadShell | null | undefined,
  now: number,
  formatClockTime?: ClockTimeFormatter,
): string | null {
  if (!shell) return null;
  if (shell.status === "failed" && shell.providerRetryAt !== undefined)
    return providerRetryLabel(shell.providerRetryAt, now, formatClockTime, turnWait(shell));
  if (shell.activityRunStatus !== "running") return null;
  const words = shell.latestVisibleMessage;
  const saidAt = words?.role === "assistant" ? DateTime.toEpochMillis(words.updatedAt) : 0;
  return silentStep(shell, saidAt, now)?.text ?? quietTurnLabel(quietTurnSince(shell), now);
}

/** What a subagent needs from the owner, and the words for it. */
export const SUBAGENT_NEEDS = {
  approval: "Needs your approval",
  key: "Needs a key",
  input: "Needs your answer",
} as const;
export type SubagentNeed = keyof typeof SUBAGENT_NEEDS;

/** By its own chat, and by whether its lead's chat lists it (or one under it) as asking. */
export function subagentNeedsYou(
  chat: OrchestrationV2ThreadShell | null | undefined,
  listed: { readonly approval?: boolean; readonly any?: boolean } = {},
): SubagentNeed | null {
  const waitsOn = chat ? subagentWaitsOn(chat) : null;
  if (waitsOn === "approval" || listed.approval) return "approval";
  if (waitsOn !== "user_input" && !listed.any) return null;
  // A request for a key is listed as a question whose id is the key card's.
  return waitsOn === "user_input" &&
    chat?.pendingRuntimeRequest?.id.startsWith(SECRET_REQUEST_TURN_ITEM_ID_PREFIX)
    ? "key"
    : "input";
}

/**
 * "Reconnecting" or "Offline" while the computer a working subagent runs on can't be reached: what
 * this app last heard of it, and its clock, say nothing about now. Null while it can be.
 */
export function subagentAwayLabel(
  status: OrchestrationV2TurnItemStatus,
  phase: EnvironmentConnectionPhase | undefined,
): string | null {
  const away = isActiveSubagentStatus(status) ? connectionWorkStatus(phase) : null;
  return away === null ? null : connectionWorkLabel(away);
}

/** What a subagent's one-line row says after its name, in every state. */
export interface SubagentLine {
  /** A state worth its own word before the detail; plain work and success need none. */
  readonly lead: string | null;
  readonly tone: "needs-you" | "failed" | "plain";
  readonly detail: string | null;
}

/**
 * One line for a list row: what a working subagent is doing, what came of a finished one, why one
 * failed, or what one needs from the owner. Every state has a line, so a row keeps its height.
 */
export function subagentLine(input: {
  readonly status: OrchestrationV2TurnItemStatus;
  readonly formatClockTime?: ClockTimeFormatter;
  readonly needsYou?: SubagentNeed | null | undefined;
  readonly usageLimitPause?: OrchestrationV2UsageLimitPause | undefined;
  /** Its `subagentAwayLabel`. */
  readonly away?: string | null | undefined;
  /** What it waits on after its turn ended ("Waiting on 2 subagents"). */
  readonly waitLabel?: string | null | undefined;
  /** The step of getting it going on the other computer. */
  readonly preparing?: string | null | undefined;
  readonly activity?: string | null | undefined;
  readonly progress?: string | null | undefined;
  readonly result?: string | null | undefined;
}): SubagentLine {
  if (input.usageLimitPause !== undefined) {
    return {
      lead: null,
      tone: "plain",
      detail: subagentUsageLimitStatusLine(input.usageLimitPause, input.formatClockTime),
    };
  }
  if (input.needsYou) {
    return { lead: SUBAGENT_NEEDS[input.needsYou], tone: "needs-you", detail: null };
  }
  if (input.away) return { lead: null, tone: "plain", detail: input.away };
  const came =
    subagentResultLine(input.result, input.status) ??
    subagentCardDetail(input.progress, input.status);
  switch (input.status) {
    case "completed":
      return { lead: null, tone: "plain", detail: came ?? "Finished" };
    case "failed":
      return { lead: "Failed", tone: "failed", detail: came };
    case "cancelled":
    case "interrupted":
      return { lead: "Stopped", tone: "plain", detail: came };
    case "idle":
      return { lead: null, tone: "plain", detail: subagentStatusLabel("idle") };
    case "pending":
      return { lead: null, tone: "plain", detail: input.preparing ?? "Starting" };
    default:
      return {
        lead: null,
        tone: "plain",
        detail:
          input.waitLabel ??
          input.activity ??
          subagentCardDetail(input.progress) ??
          "Getting started",
      };
  }
}

/** Built-in provider research subagents: code search (Explore/explorer) and web readers. */
const RESEARCH_NATIVE_TYPES = new Set(["explore", "explorer", "web-fetch"]);

/** A subagent whose job is finding things out: delegated as research, or a provider's research agent. */
export function isResearchSubagent(
  agent: Pick<OrchestrationV2Subagent, "role" | "nativeType">,
): boolean {
  if (agent.role === "research") return true;
  const type = agent.nativeType?.trim().toLowerCase();
  return type !== undefined && (RESEARCH_NATIVE_TYPES.has(type) || type.includes("research"));
}

export interface ResearchSource {
  /** The first link the report gives to this site. */
  readonly url: string;
  /** The site, without "www.". */
  readonly site: string;
}

// A link may hold a pair of brackets of its own: ".../wiki/Swift_(bird)".
const REPORT_LINK = /https?:\/\/(?:[^\s<>()[\]"'`]|\([^\s<>()[\]"'`]*\))+/giu;
// Code spans keep their text; a single `_` or `*` is emphasis only at the edge of a word.
const REPORT_MARKS =
  /`([^`]*)`|\*{2,}|(?<![\p{L}\d_*])[*_]+(?=[^\s*_])|(?<=[^\s*_])[*_]+(?![\p{L}\d_*])/gu;

/**
 * The web pages a research report links to: each site once, in the order the report
 * first cites it, and how many distinct pages it linked in all.
 */
export function researchSources(report: string | null | undefined): {
  readonly sites: ReadonlyArray<ResearchSource>;
  readonly pages: number;
} {
  if (!report) return { sites: [], pages: 0 };
  const pages = new Set<string>();
  const sites = new Map<string, ResearchSource>();
  for (const [raw] of report.matchAll(REPORT_LINK)) {
    let url: URL;
    try {
      url = new URL(raw.replace(/[.,;:!?*_]+$/u, ""));
    } catch {
      continue;
    }
    pages.add(url.href);
    const site = url.hostname.replace(/^www\./u, "");
    if (site && !sites.has(site)) sites.set(site, { url: url.href, site });
  }
  return { sites: [...sites.values()], pages: pages.size };
}

/** The report a research card shows: also while the subagent rests and could go on. */
export function researchReport(
  status: OrchestrationV2TurnItemStatus,
  result: string | null | undefined,
): string | null {
  return isActiveSubagentStatus(status) || status === "failed" ? null : (result ?? null);
}

/** The opening of a research report as one plain paragraph: no headings, bullets, links or tables. */
export function researchReportPreview(
  report: string | null | undefined,
  maxChars = 280,
): string | null {
  if (!report) return null;
  const words: string[] = [];
  let length = 0;
  for (const rawLine of report.split("\n")) {
    const line = rawLine
      // Brackets that are no link are matched and kept whole: retrying from each `[` is quadratic.
      .replace(
        /!?\[([^\]]+)(?:$|\](\((?:\\.|[^\\()]|\((?:\\.|[^\\()])*\))*\))?)/g,
        (match, label: string, destination?: string) => (destination === undefined ? match : label),
      )
      .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s*)/u, "")
      .replace(REPORT_MARKS, "$1")
      .replace(/`|^\|.*\|$|^-{3,}$/gu, "")
      .replace(REPORT_LINK, "")
      .replace(/\s+/gu, " ")
      .trim();
    if (!line) continue;
    words.push(line);
    length += line.length + 1;
    if (length > maxChars) break;
  }
  const text = words.join(" ");
  if (!text) return null;
  return text.length > maxChars ? `${text.slice(0, maxChars).trimEnd()}…` : text;
}

/** An independent chat's card reads its live shell, including old creation receipts. */
export function createdChatPresentation(
  item: Pick<
    Extract<import("@t3tools/contracts").OrchestrationV2TurnItem, { type: "thread_created" }>,
    "title" | "targetModel" | "targetProviderInstanceId"
  >,
  thread: OrchestrationV2ThreadShell | null | undefined,
) {
  const deleted = thread === null || (thread !== undefined && thread.deletedAt !== null);
  const state = thread == null ? "starting" : shownRunStatus(thread);
  const needsYou = thread?.pendingRuntimeRequest != null;
  // Work it started will wake it, also after a Stop, as its row in the chat list says.
  const held =
    thread?.status !== "failed" &&
    backgroundWorkHoldsCompletion(thread?.pendingBackgroundTasks ?? []);
  const status: OrchestrationV2TurnItemStatus = deleted
    ? "cancelled"
    : needsYou
      ? "waiting"
      : held
        ? "running"
        : state === "completed"
          ? "completed"
          : state === "failed"
            ? "failed"
            : state === "cancelled" || state === "interrupted" || state === "rolled_back"
              ? "cancelled"
              : // A finished turn is "waiting" while its files are saved.
                state === "running" || state === "waiting"
                ? "running"
                : "pending";
  const statusLabel = deleted
    ? "Chat deleted"
    : needsYou
      ? "Needs you"
      : status === "completed"
        ? "Done"
        : status === "failed"
          ? "Failed"
          : status === "cancelled"
            ? "Stopped"
            : held
              ? "Waiting"
              : status === "running"
                ? "Working"
                : "Starting";
  const preview =
    thread?.createdChatPreview ??
    (thread?.latestVisibleMessage?.role === "assistant"
      ? thread.latestVisibleMessage.text
      : (thread?.currentStep?.detail ?? null));
  const error = status === "failed" ? thread?.lastError?.split(/\r?\n/u)[0]?.trim() || null : null;
  return {
    title: thread?.title || item.title || "Chat",
    status,
    statusLabel,
    tone:
      status === "completed"
        ? ("completed" as const)
        : status === "failed"
          ? ("failed" as const)
          : status === "cancelled"
            ? ("stopped" as const)
            : ("working" as const),
    detail: error ?? preview,
    preview: error ? preview : null,
    live: !deleted && ["pending", "running", "waiting"].includes(status),
    canOpenThread: !deleted,
    providerInstanceId: thread?.modelSelection.instanceId ?? item.targetProviderInstanceId,
    model: thread?.modelSelection.model ?? item.targetModel,
    startedAt:
      thread?.activityRunStartedAt ??
      thread?.latestRunStartedAt ??
      thread?.latestRunRequestedAt ??
      null,
    completedAt: thread?.latestRunCompletedAt ?? null,
  };
}

/** The most logos a subagent team's ring shows. */
export const TEAM_RING_MAX = 6;

/**
 * Where each of `count` logos sits on a subagent team's ring, as percentages of the mark:
 * from the top, clockwise. One logo sits in the middle; a pair or trio sits a little nearer the
 * middle so it still reads as a ring.
 */
export function teamRingSlots(count: number): ReadonlyArray<{ left: number; top: number }> {
  if (count <= 1) return [{ left: 50, top: 50 }];
  const radius = count <= 3 ? 26 : 29;
  return Array.from({ length: count }, (_, index) => {
    const angle = -Math.PI / 2 + (index * 2 * Math.PI) / count;
    return {
      left: Math.round((50 + radius * Math.cos(angle)) * 100) / 100,
      top: Math.round((50 + radius * Math.sin(angle)) * 100) / 100,
    };
  });
}
