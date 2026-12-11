/**
 * The details a chat row in the sidebar or the phone's chat list can show, each of which the
 * user can turn off. Rows keep their title, status and time; these are the extras around
 * them. Hidden ids are stored per device, so a new detail shows until someone hides it.
 */

/** Ids are stored in settings: never rename one. */
export const CHAT_ROW_DETAILS = [
  { id: "picture", label: "Agent picture", web: true, phone: true },
  { id: "preview", label: "Chat previews", web: true, phone: true },
  { id: "waiting", label: "What it's waiting on", web: true, phone: false },
  { id: "branch", label: "Branch and worktree", web: true, phone: false },
  { id: "computer", label: "Computer and cloud", web: true, phone: true },
  { id: "pullRequest", label: "Pull request", web: true, phone: true },
  { id: "changes", label: "Lines changed", web: true, phone: false },
  { id: "activity", label: "Terminals, CPU and GPU", web: true, phone: false },
  { id: "agent", label: "Agent icon", web: true, phone: true },
] as const;

export type ChatRowDetailId = (typeof CHAT_ROW_DETAILS)[number]["id"];
export type ChatRowSurface = "web" | "phone";

export type ChatRowDetailVisibility = Readonly<Record<ChatRowDetailId, boolean>>;

/** The details a surface offers, in the order its settings list them. */
export function chatRowDetailsFor(surface: ChatRowSurface) {
  return CHAT_ROW_DETAILS.filter((detail) => detail[surface]);
}

/** Which details show, from the stored hidden ids (unknown ids are ignored). */
export function chatRowDetailVisibility(
  hidden: ReadonlyArray<string> | undefined,
): ChatRowDetailVisibility {
  const hiddenIds = new Set(hidden ?? []);
  return Object.fromEntries(
    CHAT_ROW_DETAILS.map((detail) => [detail.id, !hiddenIds.has(detail.id)]),
  ) as Record<ChatRowDetailId, boolean>;
}

/** The stored hidden ids after turning one detail on or off; kept in a stable order. */
export function toggleChatRowDetail(
  hidden: ReadonlyArray<string> | undefined,
  id: ChatRowDetailId,
  shown: boolean,
): ReadonlyArray<string> {
  const next = new Set(hidden ?? []);
  if (shown) next.delete(id);
  else next.add(id);
  const known = CHAT_ROW_DETAILS.map((detail) => detail.id).filter((detail) => next.has(detail));
  // Ids a newer build stored stay put, after the known ones.
  const unknown = [...next].filter((detail) => !CHAT_ROW_DETAILS.some((d) => d.id === detail));
  return [...known, ...unknown];
}
