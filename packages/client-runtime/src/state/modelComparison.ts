import {
  type ModelSelection,
  type OrchestrationV2RunStatus,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { hasUnseenCompletion } from "./chatOrder.ts";
import { arrayElementsEqual } from "./entities.ts";
import type { EnvironmentThreadShell } from "./models.ts";

/** Validate both picker additions and submission against the live selections. */
export function comparisonSelectionError(
  selections: ReadonlyArray<Pick<ModelSelection, "instanceId" | "model">>,
): string | null {
  if (selections.length < 2 || selections.length > 4) return "Choose two to four models.";
  if (
    new Set(selections.map((selection) => JSON.stringify([selection.instanceId, selection.model])))
      .size !== selections.length
  )
    return "Choose different models.";
  return null;
}

const RUN_STATUS_WORD: Record<OrchestrationV2RunStatus, string> = {
  preparing: "Starting",
  queued: "Queued",
  starting: "Starting",
  running: "Working",
  // A finished turn whose files are being saved.
  waiting: "Working",
  completed: "Done",
  failed: "Failed",
  cancelled: "Stopped",
  interrupted: "Stopped",
  rolled_back: "Ready",
};

/** What one compared chat is doing, in a word. */
export function comparisonMemberStatus(
  thread: Pick<
    EnvironmentThreadShell,
    | "hasPendingApprovals"
    | "hasPendingUserInput"
    | "pendingSubagentRequest"
    | "runtime"
    | "latestRun"
  >,
): string {
  if (thread.hasPendingApprovals || thread.hasPendingUserInput || thread.pendingSubagentRequest)
    return "Needs you";
  // Background work or subagents will wake it, the same rule as the chat list.
  if (thread.runtime?.status === "idle") return "Waiting";
  // A failed try that is followed by another one by itself is still work in progress.
  if (thread.runtime?.status === "failed" && thread.runtime.retryAt !== undefined) return "Working";
  const status = thread.runtime?.status ?? thread.latestRun?.status;
  return status ? RUN_STATUS_WORD[status] : "Ready";
}

/** Each comparison's row by its first member, kept so other chats' updates don't redraw it. */
const comparisonRows = new WeakMap<
  EnvironmentThreadShell,
  {
    readonly title: string;
    readonly members: ReadonlyArray<EnvironmentThreadShell>;
    readonly row: EnvironmentThreadShell;
  }
>();

/** Collapse a comparison into its first available member, combining attention and activity. */
export function groupComparisonThreads(
  threads: ReadonlyArray<EnvironmentThreadShell>,
): ReadonlyArray<EnvironmentThreadShell> {
  if (!threads.some((thread) => thread.source.comparison != null)) return threads;
  const byKey = new Map(threads.map((thread) => [`${thread.environmentId}:${thread.id}`, thread]));
  const seen = new Set<string>();
  return threads.flatMap((thread) => {
    const group = thread.source.comparison;
    if (!group || thread.archivedAt !== null || thread.settledAt !== null) return [thread];
    const key = `${thread.environmentId}:${group.id}`;
    if (seen.has(key)) return [];
    seen.add(key);
    const members = group.threadIds.flatMap((id) => {
      const member = byKey.get(`${thread.environmentId}:${id}`);
      return member &&
        member.archivedAt === null &&
        member.deletedAt === null &&
        member.settledAt === null
        ? [member]
        : [];
    });
    const representative = members[0] ?? thread;
    const kept = comparisonRows.get(representative);
    if (kept && kept.title === group.title && arrayElementsEqual(kept.members, members)) {
      return [kept.row];
    }
    const working = members.find(
      (member) =>
        member.runtime &&
        ["running", "starting", "preparing", "queued", "waiting"].includes(member.runtime.status),
    );
    const failed = members.filter(
      (member) => member.runtime?.status === "failed" || member.latestRun?.status === "failed",
    );
    const activity =
      working ??
      failed.find(hasUnseenCompletion) ??
      failed[0] ??
      members.find((member) => member.runtime?.status === "idle");
    const row = {
      ...representative,
      title: `Compare: ${group.title}`,
      hasPendingApprovals: members.some((member) => member.hasPendingApprovals),
      hasPendingUserInput: members.some((member) => member.hasPendingUserInput),
      hasActionableProposedPlan: members.some((member) => member.hasActionableProposedPlan),
      pendingSubagentRequest:
        members.find((member) => member.pendingSubagentRequest)?.pendingSubagentRequest ?? null,
      // The run and the last visit belong to one chat: opening the comparison marks each on its own.
      ...(activity
        ? {
            runtime: activity.runtime,
            latestRun: activity.latestRun,
            lastVisitedAt: activity.lastVisitedAt,
          }
        : {}),
      pendingBackgroundTasks: members.flatMap((member) => member.pendingBackgroundTasks),
    };
    comparisonRows.set(representative, { title: group.title, members, row });
    return [row];
  });
}

/** Which row of a grouped list stands for this chat: its own, or its comparison's. */
export function comparisonRowRef(
  grouped: ReadonlyArray<EnvironmentThreadShell>,
  ref: ScopedThreadRef,
): ScopedThreadRef {
  let shared: EnvironmentThreadShell | undefined;
  for (const thread of grouped) {
    if (thread.environmentId !== ref.environmentId) continue;
    if (thread.id === ref.threadId) return ref;
    if (
      thread.archivedAt === null &&
      thread.settledAt === null &&
      thread.source.comparison?.threadIds.includes(ref.threadId)
    )
      shared = thread;
  }
  return shared ? { environmentId: shared.environmentId, threadId: shared.id } : ref;
}

/** Send every member once. Report individual failures so retrying never duplicates successful sends. */
export async function sendComparisonFollowUp<T>(
  members: ReadonlyArray<T>,
  send: (member: T) => Promise<void>,
) {
  return Promise.all(
    members.map(async (member) => {
      try {
        await send(member);
        return { member, error: null };
      } catch (error) {
        return {
          member,
          error: error instanceof Error ? error.message : "Could not send the follow-up.",
        };
      }
    }),
  );
}

/** Every member uses the regular bootstrap path, with a required, separate worktree in Git. */
export function comparisonThreadInput(input: {
  readonly turn: import("../operations/commands.ts").StartThreadTurnInput & {
    readonly createdAt: string;
  };
  readonly projectId: import("@t3tools/contracts").ProjectId;
  readonly workspaceRoot: string;
  readonly title: string;
  readonly isGitRepo: boolean;
  readonly baseBranch: string | null;
  readonly startFromOrigin?: boolean;
}): import("../operations/commands.ts").StartThreadTurnInput & { readonly createdAt: string } {
  const { turn } = input;
  if (!turn.modelSelection) throw new Error("Choose a model for each chat.");
  if (input.isGitRepo && !input.baseBranch)
    throw new Error("Choose a base branch for the comparison.");
  return {
    ...turn,
    bootstrap: {
      createThread: {
        projectId: input.projectId,
        title: input.title,
        modelSelection: turn.modelSelection,
        runtimeMode: turn.runtimeMode,
        interactionMode: turn.interactionMode,
        branch: input.baseBranch,
        worktreePath: null,
        createdAt: turn.createdAt,
      },
      ...(input.isGitRepo && input.baseBranch
        ? {
            prepareWorktree: {
              projectCwd: input.workspaceRoot,
              baseBranch: input.baseBranch,
              requireWorktree: true,
              ...(input.startFromOrigin ? { startFromOrigin: true } : {}),
            },
          }
        : {}),
      runSetupScript: true,
    },
  };
}
