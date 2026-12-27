import type { OrchestrationV2ProviderGoal } from "@t3tools/contracts";

export type GoalCommand =
  | { readonly type: "show" }
  | { readonly type: "clear" }
  | { readonly type: "pause" }
  | { readonly type: "resume" }
  | { readonly type: "set"; readonly objective: string };

/**
 * Parses a `/goal` message the way the Codex TUI does: `clear`, `pause` and
 * `resume` control the current goal, a bare `/goal` shows it, and any other
 * text becomes the new objective. Returns null for every other message.
 */
export function parseGoalCommand(text: string): GoalCommand | null {
  const match = /^\/goal(?:\s+([\s\S]*))?$/u.exec(text.trim());
  if (match === null) return null;
  const argument = (match[1] ?? "").trim();
  switch (argument.toLowerCase()) {
    case "":
    case "edit":
      return { type: "show" };
    case "clear":
      return { type: "clear" };
    case "pause":
      return { type: "pause" };
    case "resume":
      return { type: "resume" };
    default:
      return { type: "set", objective: argument };
  }
}

/** What a bare `/goal` answers. */
export const describeGoal = (goal: OrchestrationV2ProviderGoal | null | undefined): string =>
  goal == null ? "No goal is set." : `Goal ${goal.status.replace("_", " ")}: ${goal.objective}`;

/** Codex and Muse stop a goal when a turn hits a usage limit or fails, and never start it again themselves. */
export const goalStoppedByFailure = (
  goal: OrchestrationV2ProviderGoal | null | undefined,
): boolean => goal?.status === "usage_limited" || goal?.status === "blocked";

/** SSHCode's own message that carries on after a usage limit, a failed turn or a sign-out. */
export const carriesOnAfterFailure = (messageId: string): boolean =>
  /^(?:limit-resume|provider-retry|signin-resume):/.test(messageId);
