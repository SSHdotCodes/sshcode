import {
  type ChatStatus,
  type ChatStatusInput,
  resolveChatStatus,
} from "@t3tools/client-runtime/state/chat-order";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useEffect, useMemo, useRef } from "react";

import { announce } from "../../lib/announce";
import { useChildThreadInputs } from "../../state/entities";

type AnnouncedChat = ChatStatusInput &
  Pick<EnvironmentThreadShell, "environmentId" | "id" | "latestRun"> &
  Partial<Pick<EnvironmentThreadShell, "hasActionableProposedPlan">> & {
    readonly source?: { readonly pendingRuntimeRequest?: { readonly id?: string } | null } | null;
  };

const NEEDS_YOU: Partial<Record<ChatStatus, string>> = {
  approval: "Approval needed",
  input: "Question for you",
  limited: "Usage limit reached",
  failed: "Failed",
};

interface AnnouncementSnapshot {
  readonly chatKey: string;
  readonly status: ChatStatus;
  readonly requestId: string | null;
  readonly hasActionableProposedPlan: boolean;
}

function inputAnnouncement(requestId: string | null): string {
  if (requestId?.startsWith("turn-item:secret-request:api-key:")) return "API key needed";
  if (requestId?.startsWith("turn-item:secret-request:")) return "Secret needed";
  return "Question for you";
}

/** What is worth saying when a chat goes from one status or pending card to the next. */
export function chatStatusNews(
  previous: Pick<AnnouncementSnapshot, "status" | "requestId" | "hasActionableProposedPlan">,
  next: Pick<AnnouncementSnapshot, "status" | "requestId" | "hasActionableProposedPlan">,
  latestRunStatus: string | undefined,
): string | null {
  const { status, requestId, hasActionableProposedPlan } = next;
  const planReady = hasActionableProposedPlan && (status === "ready" || status === "waiting");
  const hadPlanReady =
    previous.hasActionableProposedPlan &&
    (previous.status === "ready" || previous.status === "waiting");
  if (planReady && !hadPlanReady) return "Plan ready";

  if (status === "input") {
    if (previous.status !== "input" || (requestId !== null && requestId !== previous.requestId)) {
      return inputAnnouncement(requestId);
    }
    return null;
  }
  if (status === "approval") {
    if (
      previous.status !== "approval" ||
      (requestId !== null && requestId !== previous.requestId)
    ) {
      return "Approval needed";
    }
    return null;
  }

  if (previous.status === status) return null;
  if (status === "working") return "Working";
  // Its subagents or monitors go on by themselves; the turn that follows says when all is done.
  if (status === "waiting") return null;
  if (status !== "ready") return NEEDS_YOU[status] ?? null;
  if (previous.status !== "working" && previous.status !== "waiting") return null;
  return latestRunStatus === "completed" ? "Finished" : "Stopped";
}

/**
 * Tells a person who cannot see the open chat that its agent started, finished or needs them. The
 * answer itself is not read out while it streams: it is there to walk through once this says so.
 */
export function ChatStatusAnnouncement({
  chatKey,
  thread,
  chatTitle,
}: {
  readonly chatKey: string;
  readonly thread: AnnouncedChat;
  /** Provided in split view so a screen reader knows which visible chat spoke. */
  readonly chatTitle?: string | undefined;
}) {
  const status = resolveChatStatus(thread);
  const latestRunStatus = thread.latestRun?.status;
  const { environmentId, id } = thread;
  const askingSubagents = useChildThreadInputs(
    useMemo(() => scopeThreadRef(environmentId, id), [environmentId, id]),
  );
  // The status can be a subagent's request, whose id tells the next one from this one.
  const ownRequest =
    status === "approval"
      ? thread.hasPendingApprovals
      : status !== "input" || thread.hasPendingUserInput;
  const asker = ownRequest
    ? thread
    : askingSubagents.find((child) => child.hasPendingApprovals === (status === "approval"));
  const requestId = asker?.source?.pendingRuntimeRequest?.id ?? null;
  const hasActionableProposedPlan = thread.hasActionableProposedPlan === true;
  const last = useRef<AnnouncementSnapshot | null>(null);
  // React keeps the pane's refs when it hides it. The list announces what happens
  // while it is hidden, so reopening starts a fresh visit.
  useEffect(
    () => () => {
      last.current = null;
    },
    [],
  );
  useEffect(() => {
    const previous = last.current;
    const current: AnnouncementSnapshot = {
      chatKey,
      status,
      requestId,
      hasActionableProposedPlan,
    };
    last.current = current;
    if (previous?.chatKey !== chatKey) return;
    const news = chatStatusNews(previous, current, latestRunStatus);
    if (news !== null) {
      const prefix = chatTitle?.trim();
      announce(prefix ? `${prefix}: ${news}` : news);
    }
  }, [chatKey, chatTitle, hasActionableProposedPlan, latestRunStatus, requestId, status]);
  return null;
}
