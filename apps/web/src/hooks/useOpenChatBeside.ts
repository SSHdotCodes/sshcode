import type { ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate, useParams } from "@tanstack/react-router";
import { useCallback } from "react";
import { isChatWindow } from "../chatWindow/chatWindowRole";
import { openChatWindow } from "../chatWindow/chatWindows";
import { readThreadShell } from "../state/entities";
import { buildThreadRouteParams, resolveThreadRouteRef } from "../threadRoutes";
import { keepResultWalk } from "../subagentResults";
import { useSplitChatStore } from "../splitChatStore";

export function isSplittableChat(ref: ScopedThreadRef) {
  const thread = readThreadShell(ref);
  return thread !== null && !thread.archivedAt && !thread.deletedAt && !thread.source.comparison;
}

export function useOpenChatBeside() {
  const active = useParams({ strict: false, select: resolveThreadRouteRef });
  const navigate = useNavigate();
  return useCallback(
    async (beside: ScopedThreadRef, from = active) => {
      if (!from || !isSplittableChat(from) || !isSplittableChat(beside)) return;
      // A chat's own window shows one chat, so the other one gets a window too.
      if (isChatWindow()) return openChatWindow(beside);
      useSplitChatStore.getState().openBeside(from, beside);
      await navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(beside),
        state: keepResultWalk(active),
      });
    },
    [active, navigate],
  );
}
