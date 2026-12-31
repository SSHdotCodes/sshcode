/**
 * Asked over the control socket by a command that holds a key and went on when its server
 * stopped (`cli/projectSecret.ts`). The next server does not know that command, and no key list
 * shows that its chat is linked now.
 *
 * @module secrets/KeptCommandChat
 */
import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { callerThreadAccess } from "../mcp/threadAccess.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";

/**
 * `ended`: the chat, or one it is a subagent of, is linked or deleted. `unknown` is no
 * answer: a server that starts cannot read its chats yet, and the command goes on.
 */
export type KeptCommandChat = "private" | "ended" | "unknown";

export const keptCommandChat = (chatId: ThreadId) =>
  Effect.gen(function* () {
    const threads = yield* Threads.ThreadManagementService;
    const shell = yield* threads.getThreadShell(chatId);
    if (shell === null) return "unknown" satisfies KeptCommandChat;
    if (shell.deletedAt) return "ended" satisfies KeptCommandChat;
    const access = yield* callerThreadAccess(threads, shell);
    return (access.restricted ? "ended" : "private") satisfies KeptCommandChat;
  }).pipe(Effect.orElseSucceed((): KeptCommandChat => "unknown"));
