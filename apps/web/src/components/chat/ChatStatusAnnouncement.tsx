import {
  type ChatStatus,
  type ChatStatusInput,
  resolveChatStatus,
} from "@t3tools/client-runtime/state/chat-order";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { useEffect, useRef } from "react";

import { announce } from "../../lib/announce";

type AnnouncedChat = ChatStatusInput & Pick<EnvironmentThreadShell, "latestRun">;

const NEEDS_YOU: Partial<Record<ChatStatus, string>> = {
  approval: "Approval needed",
  input: "Question for you",
  limited: "Usage limit reached",
  failed: "Failed",
};

/** What is worth saying when a chat goes from one status to the next. */
export function chatStatusNews(
  previous: ChatStatus,
  status: ChatStatus,
  latestRunStatus: string | undefined,
): string | null {
  if (previous === status) return null;
  if (status === "working") return "Working";
  // Its subagents or monitors go on by themselves; the turn that follows says when all is done.
  if (status === "waiting") return null;
  if (status !== "ready") return NEEDS_YOU[status] ?? null;
  if (previous !== "working" && previous !== "waiting") return null;
  return latestRunStatus === "completed" ? "Finished" : "Stopped";
}

/**
 * Tells a person who cannot see the open chat that its agent started, finished or needs them. The
 * answer itself is not read out while it streams: it is there to walk through once this says so.
 */
export function ChatStatusAnnouncement({
  chatKey,
  thread,
}: {
  readonly chatKey: string;
  readonly thread: AnnouncedChat;
}) {
  const status = resolveChatStatus(thread);
  const latestRunStatus = thread.latestRun?.status;
  const last = useRef({ chatKey, status });
  useEffect(() => {
    const previous = last.current;
    last.current = { chatKey, status };
    if (previous.chatKey !== chatKey) return;
    const news = chatStatusNews(previous.status, status, latestRunStatus);
    if (news !== null) announce(news);
  }, [chatKey, latestRunStatus, status]);
  return null;
}
