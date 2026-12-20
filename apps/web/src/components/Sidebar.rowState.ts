/** The status a chat row can show, by the mark it carries. */
export type SidebarRowStatusIcon = "working" | "waiting" | "approval" | "input" | "failed" | "woke";

export interface SidebarRowStatePlacement {
  /** What ends the title's line: when the chat last moved, a Woke reminder, or nothing. */
  readonly titleEnd: "time" | "woke" | null;
  /** The state leads the line under the title, ahead of its preview. */
  readonly stateBelow: boolean;
  /** The state carries its own elapsed time ("Working 4m"). */
  readonly stateClock: boolean;
}

/**
 * Where a card row says what its chat is doing, so every row reads the same way: the title,
 * then the time at the end of its line; what the chat is doing leads the line below, before
 * its preview. A row shows one elapsed time at most. A working or waiting state counts up in
 * place of the time, and a progress line that reports its own age ("longest 12m", "Command
 * quiet for 5 min") replaces both. Woke is a reminder about the row, not work, so it stays
 * where the time would be.
 */
export function resolveSidebarRowStatePlacement(input: {
  readonly statusIcon: SidebarRowStatusIcon | null;
  /** The state counts from when its turn or wait began (working, waiting, quiet). */
  readonly statusCounts: boolean;
  /** The line under the title reports live progress with its own time. */
  readonly progressShown: boolean;
}): SidebarRowStatePlacement {
  if (input.statusIcon === "woke")
    return { titleEnd: "woke", stateBelow: false, stateClock: false };
  const stateBelow = input.statusIcon !== null;
  return {
    titleEnd: (stateBelow && input.statusCounts) || input.progressShown ? null : "time",
    stateBelow,
    stateClock: stateBelow && input.statusCounts && !input.progressShown,
  };
}

/**
 * A wait's detail as it reads after the row's own "Waiting" state: "Waiting 3m · 1 background
 * command", not "Waiting 3m · Waiting on 1 background command".
 */
export function waitDetailAfterWaitingState(line: string): string {
  const match = /^Waiting on (?:an? )?(.+)$/.exec(line);
  if (!match) return line;
  const rest = match[1]!;
  return rest.charAt(0).toUpperCase() + rest.slice(1);
}
