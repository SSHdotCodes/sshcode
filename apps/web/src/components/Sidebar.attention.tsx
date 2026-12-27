import * as Equal from "effect/Equal";
import {
  buildChatTabs,
  chatTabShowsThread,
  resolveSelectedChatTab,
} from "@t3tools/client-runtime/state/chat-tabs";
import { groupComparisonThreads } from "@t3tools/client-runtime/state/model-comparison";
import { Atom } from "effect/reactivity";
import type { SidebarThreadSummary } from "../types";
import { filterSidebarThreads, filterSidebarV2VisibleThreads } from "./Sidebar.logic";
import { withoutWorkflowRunChats } from "./workflows/WorkflowRunChatsTracker";

export type SidebarAttentionCounts = { readonly unread: number; readonly needsYou: number };
export const sidebarAttentionSourceAtom = Atom.make<{
  readonly threads: readonly SidebarThreadSummary[];
  readonly visits: Readonly<Record<string, string | undefined>>;
  readonly discordMode: boolean;
  readonly now?: number;
}>({ threads: [], visits: {}, discordMode: false }).pipe(Atom.keepAlive);

/** The chats the open list shows with these choices, so that both count the same ones. */
export function sidebarAttentionThreads(input: {
  readonly allThreads: readonly SidebarThreadSummary[];
  readonly environments: ReadonlyArray<{ readonly environmentId: string }>;
  readonly hiddenWorkflowChats: ReadonlySet<string> | null;
  readonly machineSelection: string;
  readonly chatTabSelection: string;
  readonly chatTabCatalog: NonNullable<Parameters<typeof buildChatTabs>[1]["catalog"]>;
}): readonly SidebarThreadSummary[] {
  const { allThreads, machineSelection } = input;
  const homeThreads = withoutWorkflowRunChats(allThreads, input.hiddenWorkflowChats);
  const visible = filterSidebarV2VisibleThreads(groupComparisonThreads(homeThreads), null);
  const tabs = buildChatTabs(visible, {
    catalog: input.chatTabCatalog,
    threadKey: (thread) => `${thread.environmentId}:${thread.id}`,
    status: () => null,
  });
  const selectedTab = resolveSelectedChatTab(input.chatTabSelection, tabs);
  const selectedMachine = input.environments.some((env) => env.environmentId === machineSelection)
    ? machineSelection
    : "all";
  // Subagents stay out of the roster in both modes, as the sidebar keeps them.
  return visible.filter((thread) => {
    const key = `${thread.environmentId}:${thread.id}`;
    return (
      chatTabShowsThread(selectedTab, tabs, key) &&
      (selectedMachine === "all" || thread.environmentId === selectedMachine)
    );
  });
}

export const sidebarAttentionCountsAtom = Atom.make((get): SidebarAttentionCounts => {
  const source = get(sidebarAttentionSourceAtom);
  const result = filterSidebarThreads(
    source.threads,
    "all",
    source.visits,
    source.discordMode,
    source.now,
  );
  return { unread: result.unreadCount, needsYou: result.needsYouCount };
}).pipe(
  // Every change of any chat counts again, and the numbers are nearly always the same.
  Atom.withEquality((before, after) => Equal.equals(before, after)),
  Atom.keepAlive,
);

const unreadLabel = (n: number) => `${n} unread ${n === 1 ? "chat" : "chats"}`;
const needsYouLabel = (n: number) => `${n} ${n === 1 ? "chat needs" : "chats need"} you`;

export function sidebarAttentionDescription(counts: SidebarAttentionCounts): string {
  return `${unreadLabel(counts.unread)}, ${needsYouLabel(counts.needsYou)}`;
}

export function sidebarToggleLabel(counts: SidebarAttentionCounts | null): string {
  const parts = ["Toggle main sidebar"];
  if (counts?.unread) parts.push(unreadLabel(counts.unread));
  if (counts?.needsYou) parts.push(needsYouLabel(counts.needsYou));
  return parts.join(", ");
}

export function SidebarAttentionBadge({ counts }: { counts: SidebarAttentionCounts }) {
  return (
    <span
      aria-hidden
      className="pointer-events-none absolute inset-0 tabular-nums"
      data-testid="sidebar-collapsed-counts"
    >
      {counts.unread > 0 ? (
        <span className="absolute -top-0.5 -left-1 flex h-3 min-w-3 items-center justify-center rounded-full bg-primary px-0.5 text-4xs leading-none font-medium text-primary-foreground">
          {counts.unread > 99 ? "99+" : counts.unread}
        </span>
      ) : null}
      {counts.needsYou > 0 ? (
        <span className="absolute -right-1 -bottom-0.5 flex h-3 min-w-3 items-center justify-center rounded-full bg-warning-foreground px-0.5 text-4xs leading-none font-medium text-background">
          {counts.needsYou > 99 ? "99+" : counts.needsYou}
        </span>
      ) : null}
    </span>
  );
}
