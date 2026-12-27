import { chatIsUnread, chatNeedsYou } from "@t3tools/client-runtime/state/chat-order";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { Persistence } from "@t3tools/client-runtime/platform";

export function threadHasUnseenCompletion(thread: EnvironmentThreadShell): boolean {
  return chatIsUnread(thread, undefined, Date.now());
}

export function threadNeedsYou(thread: EnvironmentThreadShell, now = Date.now()): boolean {
  return chatNeedsYou(thread, undefined, now);
}

export function threadHasUnreadOutput(thread: EnvironmentThreadShell): boolean {
  return chatIsUnread(thread, undefined, Date.now(), true);
}

export function homeMachineSummaries(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  previews?: ReadonlyMap<string, Persistence.ShellPreviewCounts | null>,
) {
  const machines = new Map<string, { needsYou: number; unread: boolean }>();
  for (const thread of threads) {
    if (previews?.has(thread.environmentId)) continue;
    if (thread.archivedAt !== null || thread.lineage.relationshipToParent === "subagent") continue;
    const machine = machines.get(thread.environmentId) ?? { needsYou: 0, unread: false };
    machine.needsYou += threadNeedsYou(thread) ? 1 : 0;
    machine.unread ||= threadHasUnreadOutput(thread);
    machines.set(thread.environmentId, machine);
  }
  for (const [id, counts] of previews ?? []) {
    if (counts === null || counts.visibleChats > 0)
      machines.set(id, { needsYou: counts?.needsYou ?? 0, unread: counts?.unread ?? false });
  }
  return machines;
}
