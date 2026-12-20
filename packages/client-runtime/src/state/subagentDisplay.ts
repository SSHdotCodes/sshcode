import type {
  ModelSelection,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItemStatus,
  OrchestrationV2ThreadShell,
  OrchestrationProjectShell,
  ServerProvider,
  ServerProviderModel,
} from "@t3tools/contracts";
import { formatModelSlugName, resolveSelectableModel } from "@t3tools/shared/model";
import { fileBasename } from "@t3tools/shared/path";
import { composerModelName, effortChoiceLabel } from "../composerModelDisplay.ts";
import { isTerminalSubagentStatus } from "./subagentRuntime.ts";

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

/** Sibling cards from one burst fold under one row from this many; fewer stay as cards. */
export const SUBAGENT_GROUP_MIN_SIZE = 3;

/** What a group member is doing now, as its group row counts it. */
export type SubagentGroupState = "needs-you" | "working" | "done" | "failed" | "stopped" | "idle";

/** The order a reader scans a group: what waits on the owner, what still runs, then outcomes. */
const SUBAGENT_GROUP_STATES: ReadonlyArray<SubagentGroupState> = [
  "needs-you",
  "working",
  "done",
  "failed",
  "stopped",
  "idle",
];

/** In-flight states all count as working, the way the agents panel does; waiting on the owner outranks them. */
export function subagentGroupState(
  status: OrchestrationV2TurnItemStatus,
  needsYou = false,
): SubagentGroupState {
  if (needsYou) return "needs-you";
  if (status === "pending" || status === "running" || status === "waiting") return "working";
  if (status === "completed") return "done";
  if (status === "failed") return "failed";
  if (status === "idle") return "idle";
  return "stopped";
}

/** A folded group still shows these members' own cards, so their links and controls stay one tap away. */
export function subagentGroupKeepsShown(state: SubagentGroupState): boolean {
  return state === "needs-you" || state === "failed";
}

/**
 * Counts a group by each member's current state, in reading order, leaving out
 * states nobody is in. `label` joins them: "1 needs you · 2 working · 6 done".
 */
export function summarizeSubagentGroup(
  members: ReadonlyArray<{ readonly state: SubagentGroupState }>,
) {
  const tally: Record<SubagentGroupState, number> = {
    "needs-you": 0,
    working: 0,
    done: 0,
    failed: 0,
    stopped: 0,
    idle: 0,
  };
  for (const { state } of members) tally[state] += 1;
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
  if (detail.length <= 280) return detail.trimEnd().replace(/\s+/gu, " ") || null;
  const whitespace = /\s+/uy;
  let compact = "";
  for (let index = 0; index < detail.length; index += 1) {
    whitespace.lastIndex = index;
    const gap = whitespace.exec(detail);
    if (gap) {
      index += gap[0].length;
      if (index === detail.length) break;
      if (compact.length > 0) compact += " ";
    }
    compact += detail[index];
    if (compact.length > 280) return `${compact.slice(0, 280).trimEnd()}…`;
  }
  return compact || null;
}

export function subagentCardDetail(detail: string | null | undefined): string | null {
  if (!detail || /^Child task ended with status\b/i.test(detail)) return null;
  return (
    detail
      .replace(/!?\[([^\]]+)\]\((?:\\.|[^\\()]|\((?:\\.|[^\\()])*\))*\)/g, "$1")
      .replace(/`/g, "")
      .replace(/^[ \t]*[-*][ \t]+/gm, "")
      .replace(/\s+/g, " ")
      .trim() || null
  );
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

const REPORT_LINK = /https?:\/\/[^\s<>()[\]"'`]+/giu;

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
      .replace(/!?\[([^\]]+)\]\((?:\\.|[^\\()]|\((?:\\.|[^\\()])*\))*\)/g, "$1")
      .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s*)/u, "")
      .replace(/[`*_]|^\|.*\|$|^-{3,}$/gu, "")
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
  const state = thread?.activityRunStatus ?? thread?.status ?? "starting";
  const needsYou = thread?.pendingRuntimeRequest != null || state === "waiting";
  const status: OrchestrationV2TurnItemStatus = deleted
    ? "cancelled"
    : needsYou
      ? "waiting"
      : state === "completed"
        ? "completed"
        : state === "failed"
          ? "failed"
          : state === "cancelled" || state === "interrupted" || state === "rolled_back"
            ? "cancelled"
            : state === "running"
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
