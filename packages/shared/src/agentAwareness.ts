import {
  isHelperThreadId,
  isProviderNativeSubagentThread,
  SECRET_REQUEST_TURN_ITEM_ID_PREFIX,
} from "@t3tools/contracts";
import type {
  EnvironmentId,
  OrchestrationV2ThreadShell,
  Project,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  backgroundWorkHoldsCompletion,
  hasPausedSubagents,
} from "./orchestrationV2PendingBackgroundWork.ts";

/** Recheck a finished chat after short gaps between automatic turns. */
export const COMPLETION_ALERT_SETTLE_MS = 5_000;

export type AgentAwarenessPhase =
  | "starting"
  | "running"
  | "waiting_for_approval"
  | "waiting_for_input"
  | "completed"
  | "failed"
  | "stale";

export interface AgentAwarenessState {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectTitle: string;
  readonly threadTitle: string;
  readonly phase: AgentAwarenessPhase;
  readonly headline: string;
  readonly detail?: string;
  readonly modelTitle: string;
  readonly updatedAt: string;
  readonly deepLink: string;
}

function buildAgentAwarenessDeepLink(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}): string {
  return `/threads/${encodeURIComponent(input.environmentId)}/${encodeURIComponent(input.threadId)}`;
}

export interface ProjectThreadAwarenessV2Input {
  readonly environmentId: EnvironmentId;
  readonly project: Pick<Project, "title">;
  readonly thread: Pick<
    OrchestrationV2ThreadShell,
    | "activityRunStatus"
    | "id"
    | "lineage"
    | "modelSelection"
    | "pendingBackgroundTasks"
    | "pendingRuntimeRequest"
    | "providerRetryAt"
    | "status"
    | "title"
    | "updatedAt"
  >;
}

/** Build relay activity directly from the V2 shell projection. */
export function projectThreadAwarenessV2(
  input: ProjectThreadAwarenessV2Input,
): AgentAwarenessState | null {
  const { environmentId, project, thread } = input;
  if (isHelperThreadId(thread.id) || thread.lineage.relationshipToParent === "subagent")
    return null;
  const phase = resolveThreadAwarenessPhaseV2(thread);
  if (phase === null) {
    return null;
  }
  const detail =
    phase === "completed"
      ? "Review the completed task."
      : phase === "failed"
        ? "The agent run failed."
        : undefined;
  return {
    environmentId,
    threadId: thread.id,
    projectTitle: project.title,
    threadTitle: thread.title,
    phase,
    headline: headlineForPhase(phase),
    ...(detail === undefined ? {} : { detail }),
    modelTitle: thread.modelSelection.model,
    updatedAt: DateTime.formatIso(thread.updatedAt),
    deepLink: buildAgentAwarenessDeepLink({ environmentId, threadId: thread.id }),
  };
}

function resolveThreadAwarenessPhaseV2(
  thread: ProjectThreadAwarenessV2Input["thread"],
): AgentAwarenessPhase | null {
  if (thread.pendingRuntimeRequest?.kind === "user_input") {
    return "waiting_for_input";
  }
  if (
    thread.pendingRuntimeRequest !== null &&
    thread.pendingRuntimeRequest.kind !== "auth_refresh"
  ) {
    return "waiting_for_approval";
  }
  switch (thread.activityRunStatus ?? thread.status) {
    case "preparing":
    case "starting":
      return "starting";
    case "running":
    case "waiting":
      return "running";
    case "completed":
      // Work that will wake the agent keeps the run going; a dev server does not.
      return backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? []) ||
        hasPausedSubagents(thread.pendingBackgroundTasks)
        ? "running"
        : "completed";
    case "failed":
      // The chat goes on by itself in a moment: only the last try's failure is one.
      return thread.providerRetryAt === undefined ? "failed" : "running";
    case "queued":
      return backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? []) ? "running" : null;
    case "idle":
    case "interrupted":
    case "cancelled":
    case "rolled_back":
      return null;
  }
}

function headlineForPhase(phase: AgentAwarenessPhase): string {
  switch (phase) {
    case "starting":
      return "Starting agent";
    case "running":
      return "Agent is working";
    case "waiting_for_approval":
      return "Approval needed";
    case "waiting_for_input":
      return "Waiting for input";
    case "completed":
      return "Agent finished";
    case "failed":
      return "Agent failed";
    case "stale":
      return "Update delayed";
  }
}

// The activity run stays set when a follow-up is queued behind a blocked run;
// older servers omit it, so fall back to the latest run's status.
const isChildRunLive = (
  thread: Pick<OrchestrationV2ThreadShell, "activityRunStatus" | "status">,
) =>
  thread.activityRunStatus !== undefined
    ? thread.activityRunStatus !== null
    : thread.status === "preparing" ||
      thread.status === "starting" ||
      thread.status === "running" ||
      thread.status === "waiting";

/**
 * Who a subagent waits on, for every place that says so. An approval or
 * a key is the user's to give. A delegated subagent's question (forked from a
 * workflow node, or running on another computer) goes to its lead, which answers
 * it or asks the user itself. Provider-native subagents ask on their parent.
 */
export function subagentWaitsOn(
  thread: OrchestrationV2ThreadShell,
): "approval" | "user_input" | "lead" | null {
  const request = thread.pendingRuntimeRequest;
  if (
    request == null ||
    request.kind === "auth_refresh" ||
    thread.lineage.relationshipToParent !== "subagent" ||
    isProviderNativeSubagentThread(thread)
  ) {
    return null;
  }
  const remote = thread.lineage.parentEnvironmentId !== undefined;
  const question =
    request.kind === "user_input" && !request.id.startsWith(SECRET_REQUEST_TURN_ITEM_ID_PREFIX);
  // A question can outlive the turn. Across computers it still holds up the
  // task's result until the lead answers it.
  if (!isChildRunLive(thread))
    return remote && question && thread.status === "completed" ? "lead" : null;
  if (request.kind !== "user_input") return "approval";
  return question && (remote || thread.forkedFrom?.type === "node") ? "lead" : "user_input";
}
