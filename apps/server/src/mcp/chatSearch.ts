import {
  type OrchestratorMcpThreadSearchInput,
  type OrchestratorMcpThreadSearchResult,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import { minute } from "./agentAnswers.ts";
import { unavailable } from "./threadAccess.ts";

const DEFAULT_LIMIT = 10;

/**
 * What was said in the chats here, as agents read it. `readable` holds the chats t3_thread_read
 * opens for the caller, or null when that is every chat.
 */
export const searchChats = Effect.fn("mcp.searchChats")(function* (
  { query, projectId, limit = DEFAULT_LIMIT }: OrchestratorMcpThreadSearchInput,
  readable: ReadonlySet<ThreadId> | null,
  callerId?: ThreadId,
) {
  const threadSearch = yield* ThreadSearch.ThreadSearch;
  const found = yield* threadSearch
    .said({
      query,
      limit,
      ...(projectId === undefined ? {} : { projectId }),
      ...(readable === null ? {} : { threadIds: [...readable] }),
    })
    .pipe(Effect.mapError(unavailable));
  const matches = found.matches
    .filter(
      (match) =>
        (projectId === undefined || match.projectId === projectId) &&
        (readable === null || readable.has(match.threadId)),
    )
    .map(({ threadId, title, messageId, messageCreatedAt, activityAt, by, snippet }) => {
      const at = messageCreatedAt ?? activityAt;
      return {
        threadId,
        title: title ?? "",
        ...(at === undefined ? {} : { at: minute(at) }),
        ...(messageId ? { by, snippet, itemId: TurnItemId.make(messageId) } : {}),
        ...(threadId === callerId ? { thisChat: true as const } : {}),
      };
    });
  const notice =
    found.complete === false
      ? "Too common to look everywhere: only the newest messages were searched. Add a rarer word."
      : matches.length === 0
        ? "No chat has all these words. Try fewer, or another spelling."
        : undefined;
  return {
    matches,
    ...(found.nextCursor === undefined ? {} : { more: true as const }),
    ...(notice === undefined ? {} : { notice }),
  } satisfies OrchestratorMcpThreadSearchResult;
});
