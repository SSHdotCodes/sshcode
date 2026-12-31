import { hasPausedSubagents } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";

import type { EnvironmentThreadShell } from "./models.ts";
import { failureNeedsYou } from "./threadInbox.ts";
import { resolveThreadSearchActivityAt } from "./threadSearch.ts";
import { effectiveSnoozed } from "./threadSettled.ts";
import { toSortableTimestamp } from "./threadSort.ts";

/**
 * What a chat is doing. Color is reserved for "act now" (approval, input), "in motion" (working)
 * and "broken" (failed, limited). Ready is the unlabeled resting state. Waiting (runtime status
 * "idle") is an agent stopped with background work that will wake it: not the user's turn yet.
 * A command it left running, such as a dev server, does not hold the chat, which reads as ready.
 */
export type ChatStatus =
  | "approval"
  | "input"
  | "working"
  | "waiting"
  | "failed"
  | "limited"
  | "ready";

export type ChatStatusInput = Pick<
  EnvironmentThreadShell,
  "hasPendingApprovals" | "hasPendingUserInput" | "pendingSubagentRequest" | "runtime"
>;

export function resolveChatStatus(thread: ChatStatusInput): ChatStatus {
  if (thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval") {
    return "approval";
  }
  if (thread.hasPendingUserInput || thread.pendingSubagentRequest === "user_input") {
    return "input";
  }
  if (
    thread.runtime !== null &&
    ["preparing", "queued", "starting", "running", "waiting"].includes(thread.runtime.status)
  ) {
    return "working";
  }
  if (thread.runtime?.status === "idle") {
    return "waiting";
  }
  if (thread.runtime?.status === "failed") {
    // The agent goes on by itself in a moment, so for everybody else it is still at work.
    if (thread.runtime.retryAt !== undefined) return "working";
    return thread.runtime.lastErrorClass === "usage_limit" ? "limited" : "failed";
  }
  return "ready";
}

/** A turn in flight, work that will wake it, or a request for the user. */
export function isChatBusy(thread: ChatStatusInput): boolean {
  const status = resolveChatStatus(thread);
  return (
    status === "working" || status === "waiting" || status === "approval" || status === "input"
  );
}

/** Settling puts the chat away. A live request (including a subagent's) still brings it back. */
export function isChatOnSettledShelf(
  thread: ChatStatusInput & Partial<Pick<EnvironmentThreadShell, "settledOverride">>,
): boolean {
  return thread.settledOverride === "settled" && !isChatBusy(thread);
}

/**
 * Effective visited watermark for a thread. Servers with visited tracking
 * project `lastVisitedAt` on the shell and are authoritative, including explicit
 * rewinds from mark-unread, which a newer local watermark must not mask.
 * Pre-tracking servers omit the field, and the client's own watermark stands in.
 */
export function resolveThreadLastVisitedAt(
  serverLastVisitedAt: string | null | undefined,
  localLastVisitedAt: string | undefined,
): string | undefined {
  if (serverLastVisitedAt === undefined) return localLastVisitedAt;
  return serverLastVisitedAt ?? undefined;
}

export function hasUnseenCompletion<
  T extends {
    readonly runtime?: EnvironmentThreadShell["runtime"];
    readonly latestRun: Pick<
      NonNullable<EnvironmentThreadShell["latestRun"]>,
      "completedAt" | "status"
    > | null;
    readonly lastVisitedAt?: string | null | undefined;
  },
>(thread: T): boolean {
  if (!thread.latestRun?.completedAt) return false;
  if (thread.latestRun.status === "failed" && thread.runtime?.retryAt !== undefined) return false;
  if (thread.latestRun.status === "interrupted" || thread.latestRun.status === "cancelled") {
    return false;
  }

  const completedAt = Date.parse(thread.latestRun.completedAt);
  if (Number.isNaN(completedAt)) return false;
  if (!thread.lastVisitedAt) return false;

  const lastVisitedAt = Date.parse(thread.lastVisitedAt);
  if (Number.isNaN(lastVisitedAt)) return true;
  return completedAt > lastVisitedAt;
}

type ChatAttentionInput = ChatStatusInput & {
  readonly lastVisitedAt?: string | null | undefined;
  readonly archivedAt?: string | null | undefined;
  readonly deletedAt?: string | null | undefined;
  readonly settledOverride?: EnvironmentThreadShell["settledOverride"];
  readonly snoozedUntil?: string | null | undefined;
};

function chatIsPutAway(thread: ChatAttentionInput, nowMs: number): boolean {
  return (
    thread.archivedAt != null ||
    thread.deletedAt != null ||
    isChatOnSettledShelf(thread) ||
    (thread.snoozedUntil != null &&
      effectiveSnoozed(
        { snoozedUntil: thread.snoozedUntil },
        { now: DateTime.formatIso(DateTime.makeUnsafe(nowMs)) },
      ))
  );
}

type ChatUnreadInput = ChatAttentionInput &
  Pick<EnvironmentThreadShell, "latestRun"> & {
    readonly source?: EnvironmentThreadShell["source"] | undefined;
  };

// Discord asks about each shell several times per update. Only cache the part independent
// of the clock, so a snooze ending can reveal the same shell's unread output.
const unreadByThread = new WeakMap<ChatUnreadInput, { lastVisitedAt: string; unread: boolean }>();

/** Unread completions on all clients. Discord also shows incoming assistant text mid-turn. */
export function chatIsUnread(
  thread: ChatUnreadInput,
  localLastVisitedAt: string | undefined,
  nowMs: number,
  includeLatestMessage = false,
): boolean {
  if (chatIsPutAway(thread, nowMs)) return false;
  const lastVisitedAt = resolveThreadLastVisitedAt(thread.lastVisitedAt, localLastVisitedAt);
  if (!lastVisitedAt) return false;
  const known = includeLatestMessage ? unreadByThread.get(thread) : undefined;
  if (known?.lastVisitedAt === lastVisitedAt) return known.unread;
  const completed = hasUnseenCompletion({
    latestRun: thread.latestRun,
    runtime: thread.runtime,
    lastVisitedAt,
  });
  if (!includeLatestMessage) return completed;
  const message = thread.source?.latestVisibleMessage;
  const visitedAt = Date.parse(lastVisitedAt);
  const unread =
    completed ||
    (message?.role === "assistant" &&
      (Number.isNaN(visitedAt) || DateTime.toEpochMillis(message.updatedAt) > visitedAt));
  unreadByThread.set(thread, { lastVisitedAt, unread });
  return unread;
}

export type ChatOrderInput = ChatStatusInput &
  Pick<
    EnvironmentThreadShell,
    "id" | "environmentId" | "createdAt" | "updatedAt" | "latestUserMessageAt" | "latestRun"
  > & {
    readonly hasActionableProposedPlan?: boolean | undefined;
    readonly lineage?: EnvironmentThreadShell["lineage"] | undefined;
    readonly lastVisitedAt?: string | null | undefined;
    readonly latestUserAuthoredMessageAt?: string | null | undefined;
    readonly unsettledAt?: string | null | undefined;
    readonly source?: EnvironmentThreadShell["source"] | undefined;
  };

const TOP_LEVEL_LINEAGE = { relationshipToParent: null } as const;

/**
 * When the user or the agent last did something in a chat. The row's time
 * label reads this too, so the label and the order can't disagree.
 */
export function chatActivityMs(thread: ChatOrderInput): number {
  return toSortableTimestamp(resolveThreadSearchActivityAt(thread) ?? undefined) ?? 0;
}

/**
 * How long a finished turn must stay finished before the chat moves. A third
 * of turns start again within a minute on their own (a child reporting back,
 * a monitor waking, a queued message), and moving each would bounce the row.
 */
export const CHAT_FINISHED_SETTLE_MS = 2 * 60_000;

/** When a turn that just finished lets its chat move, or null when nothing holds it. */
export function chatSettlesAt(
  thread: ChatStatusInput & Pick<ChatOrderInput, "latestRun">,
  nowMs: number,
): number | null {
  const status = resolveChatStatus(thread);
  if (status === "failed" || status === "limited") return null;
  const completedAt = toSortableTimestamp(thread.latestRun?.completedAt ?? undefined);
  return completedAt !== null && nowMs - completedAt < CHAT_FINISHED_SETTLE_MS
    ? completedAt + CHAT_FINISHED_SETTLE_MS
    : null;
}

/**
 * Waiting on the user: an approval, an answer, an unseen failure/limit, an
 * actionable plan, or a finished turn they have not opened since. Failures and
 * requests rise immediately without the settle delay; once opened, a
 * failure drops back to idle.
 */
export function chatWaitsOnYou(
  thread: ChatOrderInput,
  /** Without it a finished turn counts at once, and an unopened failure never ages out. */
  nowMs?: number,
  localLastVisitedAt?: string | undefined,
): boolean {
  const status = resolveChatStatus(thread);
  if (status === "approval" || status === "input") return true;
  const lastVisitedAt = resolveThreadLastVisitedAt(thread.lastVisitedAt, localLastVisitedAt);
  if (status === "failed" || status === "limited") {
    const failedAt = toSortableTimestamp(thread.latestRun?.completedAt ?? thread.updatedAt) ?? 0;
    return failureNeedsYou(
      {
        runtime: thread.runtime,
        latestRun: thread.latestRun,
        updatedAt: thread.updatedAt,
        lineage: thread.lineage ?? (TOP_LEVEL_LINEAGE as EnvironmentThreadShell["lineage"]),
        lastVisitedAt,
      },
      nowMs ?? failedAt,
    );
  }
  if (status === "working") return false;
  if (thread.hasActionableProposedPlan === true) return true;
  if (status === "waiting" || hasPausedSubagents(thread.source?.pendingBackgroundTasks))
    return false;
  return (
    hasUnseenCompletion({ latestRun: thread.latestRun, lastVisitedAt }) &&
    (nowMs === undefined || chatSettlesAt(thread, nowMs) === null)
  );
}

/**
 * What "Needs you" means, everywhere it is counted or listed (chat list, Board, Overview, New chat,
 * menu bar): an approval or a question, its own or a subagent's, a plan to review once the agent
 * has stopped, and a failure or usage limit until the chat is opened. A finished turn nobody has
 * read is unread, not this. Put-away chats never ask.
 */
export function chatNeedsYou(
  thread: ChatAttentionInput &
    Pick<EnvironmentThreadShell, "latestRun" | "updatedAt" | "lineage"> & {
      readonly hasActionableProposedPlan?: boolean | undefined;
    },
  localLastVisitedAt: string | undefined,
  nowMs: number,
): boolean {
  if (chatIsPutAway(thread, nowMs)) return false;
  const status = resolveChatStatus(thread);
  if (status === "approval" || status === "input") return true;
  if (status === "working") return false;
  if (thread.hasActionableProposedPlan === true) return true;
  // Asked of every chat at once; nearly all of them never failed.
  if (status !== "failed" && status !== "limited") return false;
  const lastVisitedAt = resolveThreadLastVisitedAt(thread.lastVisitedAt, localLastVisitedAt);
  return failureNeedsYou({ ...thread, lastVisitedAt }, nowMs);
}

/** What the user last asked, so agent-started turns don't reshuffle the working chats. */
function chatAskedMs(thread: ChatOrderInput): number {
  return (
    toSortableTimestamp(thread.latestUserAuthoredMessageAt ?? undefined) ??
    toSortableTimestamp(thread.latestUserMessageAt ?? undefined) ??
    toSortableTimestamp(thread.createdAt) ??
    0
  );
}

export interface ChatPlace {
  /** 0 waits on the user, 1 is working or finished moments ago, 2 is everything else. */
  readonly tier: 0 | 1 | 2;
  /** Newest first within a tier. */
  readonly orderMs: number;
}

/**
 * Where a chat belongs in the list. Chats waiting on the user lead, so a long-running chat can't
 * bury one that needs an answer, approval, or attention on a failure. Then chats with a turn in
 * flight (or one that finished moments ago), ordered by what the user last asked, then everything
 * else by most recent activity. A settled turn held by a subagent or monitor sorts with the
 * working chats. A dev server does not hold the chat, so that one stays with the ready ones.
 */
export function chatPlace(
  thread: ChatOrderInput,
  options?: {
    /** Keeps the chat with those waiting on you, such as the one being read. */
    readonly held?: boolean;
    readonly nowMs?: number | undefined;
    /** Client-local visit fallback for pre-tracking servers where `lastVisitedAt` is absent. */
    readonly localLastVisitedAt?: string | undefined;
  },
): ChatPlace {
  const nowMs = options?.nowMs;
  if (options?.held === true || chatWaitsOnYou(thread, nowMs, options?.localLastVisitedAt))
    return { tier: 0, orderMs: chatActivityMs(thread) };
  if (
    isChatBusy(thread) ||
    // A usage limit paused its subagents: they go on by themselves, and so does the chat.
    hasPausedSubagents(thread.source?.pendingBackgroundTasks) ||
    (nowMs !== undefined && chatSettlesAt(thread, nowMs) !== null)
  )
    return { tier: 1, orderMs: chatAskedMs(thread) };
  return { tier: 2, orderMs: chatActivityMs(thread) };
}

export function compareChatPlaces(left: ChatPlace, right: ChatPlace): number {
  return left.tier - right.tier || right.orderMs - left.orderMs;
}
