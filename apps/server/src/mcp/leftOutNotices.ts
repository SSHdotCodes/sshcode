import type { ThreadId } from "@t3tools/contracts";
import type { LeftOutMcpServer } from "@t3tools/provider-core/server/mcpSession";

/**
 * What a chat says about servers that are on but stay out of it. Each is said once, and again
 * only after it changed or came back in between. `told` marks them as said, once the chat has them.
 */
export function makeLeftOutNotices() {
  const toldByThread = new Map<ThreadId, ReadonlySet<string>>();
  return (threadId: ThreadId, leftOut: ReadonlyArray<LeftOutMcpServer>) => {
    const before = toldByThread.get(threadId);
    const all = leftOut.map(
      ({ name, reason }) => `The MCP server “${name}” is left out of this chat: ${reason}.`,
    );
    return {
      notices: all.filter((notice) => !before?.has(notice)),
      told: () => {
        if (all.length === 0) toldByThread.delete(threadId);
        else toldByThread.set(threadId, new Set(all));
      },
    };
  };
}
