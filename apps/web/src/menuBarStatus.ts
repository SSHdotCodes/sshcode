import { selectHappeningNow } from "@t3tools/client-runtime/new-chat-dashboard";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { DesktopMenuBarStatus } from "@t3tools/contracts";
import { usedPercentLabel } from "@t3tools/shared/usageLimits";

/** Chats sent per section; the desktop menu lists fewer and counts the rest. */
export const MENU_BAR_MAX_CHATS = 12;
export const MENU_BAR_MAX_LIMITS = 6;

export interface MenuBarChatInput {
  readonly environmentId: string;
  readonly threadId: string;
  readonly title: string;
  readonly needsYou: boolean;
}

export interface MenuBarLimitInput {
  readonly accountLabel: string;
  readonly label: string;
  readonly usedPercent: number;
  readonly limited?: boolean;
  /** A formatted reset time, or null when the provider reports none. */
  readonly resets: string | null;
}

/**
 * The chats behind the menu-bar item, most-needed first: everything the sidebar counts under
 * "Needs you", on every computer, then the chats still working. Failures follow the requests,
 * newest first.
 */
export function menuBarChats(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  options: Parameters<typeof selectHappeningNow>[1],
): ReadonlyArray<MenuBarChatInput> {
  const { entries } = selectHappeningNow(threads, { ...options, assignFaces: false });
  const failed = entries.filter((entry) => entry.thread.runtime?.status === "failed");
  return [
    ...entries.filter((entry) => !failed.includes(entry)),
    ...failed.toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt)),
  ].map(({ thread, needsYou }) => ({
    environmentId: thread.environmentId,
    threadId: thread.id,
    title: thread.title,
    needsYou,
  }));
}

/** What the Mac menu-bar item shows. Chats and limits keep the order they arrive in. */
export function buildMenuBarStatus(input: {
  readonly chats: ReadonlyArray<MenuBarChatInput>;
  readonly limits: ReadonlyArray<MenuBarLimitInput>;
  /** Screen-recording privacy: chat titles stay out of the menu bar. */
  readonly hideTitles: boolean;
}): DesktopMenuBarStatus {
  const needsYou = input.chats.filter((chat) => chat.needsYou);
  const working = input.chats.filter((chat) => !chat.needsYou);
  const present = (chat: MenuBarChatInput) => ({
    environmentId: chat.environmentId,
    threadId: chat.threadId,
    title: input.hideTitles ? "Chat" : chat.title.replace(/\s+/g, " ").trim().slice(0, 200),
  });
  return {
    needsYou: needsYou.slice(0, MENU_BAR_MAX_CHATS).map(present),
    needsYouCount: needsYou.length,
    working: working.slice(0, MENU_BAR_MAX_CHATS).map(present),
    workingCount: working.length,
    limits: input.limits.slice(0, MENU_BAR_MAX_LIMITS).map((limit) => {
      const used = `${limit.accountLabel} · ${limit.label}: ${usedPercentLabel({ usedPercent: limit.usedPercent, limited: limit.limited })}`;
      return limit.resets === null ? used : `${used}, resets ${limit.resets}`;
    }),
  };
}
