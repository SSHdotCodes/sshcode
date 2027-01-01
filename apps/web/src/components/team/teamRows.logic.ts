import { needsYouKindLabel } from "@t3tools/client-runtime/needsYou";
import type { NeedsYouItem, ThreadUsage } from "@t3tools/contracts";
import { formatUsd } from "@t3tools/shared/usageFormat";

/** What the team page needs to know about a subagent to place it. */
export interface TeamRowFacts {
  readonly needsYou: boolean;
  readonly working: boolean;
  /** The computer can't be reached, so the last work status is unconfirmed. */
  readonly away: boolean;
  /** Waits for its plan's limit to reset, then goes on by itself. */
  readonly paused: boolean;
  readonly failed: boolean;
  readonly stopped: boolean;
  /** Epoch ms; 0 when unknown. */
  readonly startedAt: number;
  readonly finishedAt: number;
}

export type TeamGroup =
  | "needsYou"
  | "failed"
  | "working"
  | "away"
  | "paused"
  | "finished"
  | "stopped";

export const TEAM_GROUPS: ReadonlyArray<{ readonly group: TeamGroup; readonly label: string }> = [
  { group: "needsYou", label: "Needs you" },
  { group: "failed", label: "Failed" },
  { group: "working", label: "Running" },
  { group: "away", label: "Unreachable" },
  { group: "paused", label: "Paused" },
  { group: "finished", label: "Finished" },
  { group: "stopped", label: "Stopped" },
];

/** Each subagent is in one group, whatever else is true of it; the groups and the summary agree. */
const teamGroupOf = (row: TeamRowFacts): TeamGroup => {
  if (row.needsYou) return "needsYou";
  if (row.paused) return "paused";
  if (row.away) return "away";
  if (row.working) return "working";
  if (row.failed) return "failed";
  return row.stopped ? "stopped" : "finished";
};

/**
 * A lead's subagents in the order the owner reads them: who waits on the owner (longest first),
 * who failed, who works (in the order they started, so a row keeps its place while they work),
 * who waits for a limit to reset, then results and stopped agents, newest first.
 */
export function groupTeamRows<Row extends TeamRowFacts>(
  rows: ReadonlyArray<Row>,
): Record<TeamGroup, ReadonlyArray<Row>> {
  const groups: Record<TeamGroup, Row[]> = {
    needsYou: [],
    failed: [],
    working: [],
    away: [],
    paused: [],
    finished: [],
    stopped: [],
  };
  for (const row of rows) groups[teamGroupOf(row)].push(row);
  const byStart = (left: Row, right: Row) => left.startedAt - right.startedAt;
  const newestFirst = (left: Row, right: Row) => right.finishedAt - left.finishedAt;
  return {
    needsYou: groups.needsYou.toSorted(byStart),
    failed: groups.failed.toSorted(newestFirst),
    working: groups.working.toSorted(byStart),
    away: groups.away.toSorted(byStart),
    paused: groups.paused.toSorted(byStart),
    finished: groups.finished.toSorted(newestFirst),
    stopped: groups.stopped.toSorted(newestFirst),
  };
}

/**
 * "1 needs you · 11 running · 5 finished · 1 failed · 988 older"; a part with nobody in it is left
 * out. `older` ones finished in turns the chat has not loaded, and are not among the rows yet.
 * `cost` is what all of them came to.
 */
export function teamSummary(
  rows: ReadonlyArray<TeamRowFacts>,
  older = 0,
  cost: string | null = null,
): string {
  const { needsYou, working, away, paused, finished, failed, stopped } = groupTeamRows(rows);
  const parts = [
    needsYou.length > 0
      ? `${needsYou.length} ${needsYou.length === 1 ? "needs" : "need"} you`
      : null,
    working.length > 0 ? `${working.length} running` : null,
    away.length > 0 ? `${away.length} unreachable` : null,
    paused.length > 0 ? `${paused.length} paused` : null,
    finished.length > 0 ? `${finished.length} finished` : null,
    failed.length > 0 ? `${failed.length} failed` : null,
    stopped.length > 0 ? `${stopped.length} stopped` : null,
    older > 0 ? `${older.toLocaleString("en-US")} older` : null,
  ].filter((part) => part !== null);
  return parts.length === 0
    ? "No subagents yet"
    : [...parts, ...(cost === null ? [] : [`${cost} at API prices`])].join(" · ");
}

/** What usage came to at API prices; null while nothing with a known price was used. */
const costText = (amount: { readonly costUsd: number; readonly unpricedTokens: number }) =>
  amount.costUsd > 0
    ? `${amount.costUsd < 0.01 ? "<$0.01" : formatUsd(amount.costUsd)}${amount.unpricedTokens > 0 ? " +" : ""}`
    : null;

/**
 * What each subagent cost, by its chat, and what they came to together. The lead's computer does
 * not know what the ones on another computer (`someElsewhere`) used, so the sum gets a "+" too.
 */
export function teamCosts(
  perSubagent: ThreadUsage["perSubagent"],
  someElsewhere = false,
): {
  readonly byChat: ReadonlyMap<string, string>;
  readonly total: string | null;
} {
  const total = { costUsd: 0, unpricedTokens: 0 };
  const byChat = new Map<string, string>();
  for (const { threadId, ...amount } of perSubagent ?? []) {
    total.costUsd += amount.costUsd;
    total.unpricedTokens += amount.unpricedTokens;
    const text = costText(amount);
    if (text !== null) byChat.set(threadId, text);
  }
  const sum = costText(total);
  return {
    byChat,
    total: sum !== null && someElsewhere && total.unpricedTokens === 0 ? `${sum} +` : sum,
  };
}

/** The words for a lead that is gone, the same ones its own page says before it closes. */
export const TEAM_LEAD_GONE = {
  title: "That chat isn't here",
  description: "It was deleted, or the link is from another computer.",
} as const;

/**
 * What the page shows while it has no rows. A lead this app has no row for counts as gone only
 * once its computer's chat list is live and has been asked for it again, as on the chat's own
 * page; until then, and while the subagents are read, the page is loading.
 */
export function teamPlaceholder(input: {
  readonly subagentsLoaded: boolean;
  readonly lead: "known" | "deleted" | "unknown";
  readonly chatListLive: boolean;
  /** How far reading the lead from its computer got. */
  readonly leadStatus: "empty" | "cached" | "synchronizing" | "live" | "deleted";
}): "loading" | "nobody" | "gone" {
  if (input.lead === "deleted") return "gone";
  if (
    input.lead === "unknown" &&
    input.chatListLive &&
    input.leadStatus !== "empty" &&
    input.leadStatus !== "synchronizing"
  )
    return "gone";
  return input.subagentsLoaded ? "nobody" : "loading";
}

const ASK_KINDS = ["approval", "question", "secret"] as const;

/**
 * What a waiting subagent asks, as its computer lists it: the kind in the words Overview uses
 * ("Question", "Needs a key", "API key", "Approval") and the first line of the question, command or
 * key name. Null while the computer lists nothing for that subagent, or lists an earlier request.
 */
export function teamAsk(
  items: ReadonlyArray<NeedsYouItem> | null | undefined,
  threadId: string,
  requestId: string | null,
): { readonly kind: string; readonly text: string | null } | null {
  for (const item of items ?? []) {
    if (item.threadId !== threadId) continue;
    if (requestId !== null && item.requestId !== undefined && item.requestId !== requestId)
      continue;
    const kind = ASK_KINDS.find((entry) => entry === item.kind);
    if (kind === undefined) continue;
    const text =
      (kind === "question" ? item.questions?.[0]?.question : undefined) ?? item.text ?? "";
    const line = text.trim().split("\n")[0]?.trim() ?? "";
    return { kind: needsYouKindLabel({ kind, item }), text: line === "" ? null : line };
  }
  return null;
}
