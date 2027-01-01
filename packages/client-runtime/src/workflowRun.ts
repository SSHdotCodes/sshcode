import type {
  ProjectId,
  ThreadId,
  WorkflowAgentNode,
  WorkflowAgentStatus,
  WorkflowNodeId,
  WorkflowRun,
  WorkflowRunAgent,
  WorkflowRunStatus,
  WorkflowStartRequest,
} from "@t3tools/contracts";

export const WORKFLOW_AGENT_STATUS_LABEL: Record<WorkflowAgentStatus, string> = {
  planned: "Planned",
  pending: "Starting",
  running: "Running",
  waiting: "Waiting",
  completed: "Done",
  failed: "Failed",
  cancelled: "Cancelled",
  interrupted: "Interrupted",
};

export const WORKFLOW_RUN_STATUS_LABEL: Record<WorkflowRunStatus, string> = {
  starting: "Starting",
  running: "Running",
  waiting: "Waiting",
  completed: "Done",
  failed: "Failed",
  cancelled: "Cancelled",
};

/** A live run can be cancelled; one that ended can be removed. */
export function isRunLive(status: WorkflowRunStatus): boolean {
  return status === "starting" || status === "running" || status === "waiting";
}

/** A lead can finish its turn without starting every required agent. */
export function isWorkflowIncomplete(run: Pick<WorkflowRun, "status" | "diagnostics">) {
  return (
    run.status === "completed" && run.diagnostics?.some((item) => item.kind === "missing") === true
  );
}

/** "Run again": the same workflow, in the project the first run worked in. */
export function workflowRunAgainRequest(
  run: Pick<WorkflowRun, "workflowId">,
  task: string,
  leadProjectId: ProjectId | undefined,
): WorkflowStartRequest {
  return {
    workflowId: run.workflowId,
    task,
    ...(leadProjectId === undefined ? {} : { projectId: leadProjectId }),
  };
}

export function firstLine(text: string): string {
  return (
    text
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? ""
  );
}

/** Title shown on a box: its label, else what was typed, else a placeholder. */
export function agentTitle(node: WorkflowAgentNode): string {
  return node.label.trim() || firstLine(node.text) || "Untitled agent";
}

/**
 * The agents a run shows. Retry starts a new attempt in the same slot, so an
 * attempt that a later one replaced drops out.
 */
export function currentWorkflowAgents(
  agents: ReadonlyArray<WorkflowRunAgent>,
): ReadonlyArray<WorkflowRunAgent> {
  const replaced = new Set(agents.flatMap((agent) => (agent.retryOf ? [agent.retryOf] : [])));
  return replaced.size === 0 ? agents : agents.filter((agent) => !replaced.has(agent.threadId));
}

/** The newest attempt for a thread: follows Retry from attempt to attempt. */
export function latestWorkflowAttempt(
  agents: ReadonlyArray<WorkflowRunAgent>,
  threadId: ThreadId,
): ThreadId {
  let current = threadId;
  // Bounded so a malformed retry cycle can't spin.
  for (let hops = 0; hops < agents.length; hops++) {
    const next = agents.find((agent) => agent.retryOf === current);
    if (!next) break;
    current = next.threadId;
  }
  return current;
}

/** The agent for a thread, or the newest attempt that replaced it. */
export function findWorkflowAgent(
  agents: ReadonlyArray<WorkflowRunAgent>,
  threadId: ThreadId,
): WorkflowRunAgent | null {
  const latest = latestWorkflowAttempt(agents, threadId);
  return agents.find((agent) => agent.threadId === latest) ?? null;
}

/**
 * The agent a run view's selection points at. A picked thread follows Retry to
 * its newest attempt; with none picked, a box holding exactly one agent picks it.
 */
export function selectedWorkflowAgent(
  agents: ReadonlyArray<WorkflowRunAgent>,
  selection: { readonly nodeId: WorkflowNodeId; readonly threadId: ThreadId | null },
): WorkflowRunAgent | null {
  if (selection.threadId !== null) {
    const picked = findWorkflowAgent(agents, selection.threadId);
    if (picked?.nodeId === selection.nodeId) return picked;
  }
  const inBox = currentWorkflowAgents(agents).filter((agent) => agent.nodeId === selection.nodeId);
  return inBox.length === 1 ? inBox[0]! : null;
}

/** Agents with an open approval or question card, in run order. */
export function workflowAgentsNeedingYou(
  agents: ReadonlyArray<WorkflowRunAgent>,
): ReadonlyArray<WorkflowRunAgent & { readonly needs: "approval" | "input" }> {
  return currentWorkflowAgents(agents).filter(
    (agent): agent is WorkflowRunAgent & { readonly needs: "approval" | "input" } =>
      agent.needs !== undefined,
  );
}

/** "Planner · approval". */
export function workflowNeedsLabel(agent: Pick<WorkflowRunAgent, "title" | "needs">): string {
  return agent.needs ? `${agent.title} · ${agent.needs}` : agent.title;
}

export interface WorkflowAgentActions {
  /** A steer reaches a turn in flight. */
  readonly steer: boolean;
  readonly stop: boolean;
  readonly retry: boolean;
}

/** Which one-agent actions fit the agent's state. Connection and permission come on top. */
export function workflowAgentActions(
  agent: Pick<WorkflowRunAgent, "status">,
): WorkflowAgentActions {
  const { status } = agent;
  return {
    steer: status === "running" || status === "waiting",
    stop: status === "pending" || status === "running" || status === "waiting",
    retry:
      status === "completed" ||
      status === "failed" ||
      status === "cancelled" ||
      status === "interrupted",
  };
}

export type AgentChatTarget =
  | { readonly kind: "app"; readonly environmentId: string; readonly threadId: string }
  | { readonly kind: "web"; readonly url: string };

/**
 * Where an agent's chat opens. Remote agents carry a link to
 * `<app>/<environment>/<thread>`: open it in the app when this client is
 * connected to that environment, else as a web link.
 */
export function agentChatTarget(
  agent: { readonly threadId: string; readonly threadLink?: string | null | undefined },
  environmentId: string,
  isConnected: (environmentId: string) => boolean,
): AgentChatTarget {
  const local = { kind: "app", environmentId, threadId: agent.threadId } as const;
  if (!agent.threadLink) return local;
  let url: URL;
  try {
    url = new URL(agent.threadLink);
  } catch {
    return local;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return local;
  const [remoteEnvironment, remoteThread] = url.pathname.split("/").filter(Boolean).slice(-2);
  try {
    if (remoteEnvironment && remoteThread) {
      const target = decodeURIComponent(remoteEnvironment);
      if (isConnected(target)) {
        return { kind: "app", environmentId: target, threadId: decodeURIComponent(remoteThread) };
      }
    }
  } catch {
    // A malformed escape still has a usable web link.
  }
  return { kind: "web", url: url.href };
}

/** "42s", "3m 05s", "1h 02m". */
export function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${String(minutes % 60).padStart(2, "0")}m`;
}

export function elapsedBetween(
  startedAt: string | null,
  completedAt: string | null,
  now: number,
): number | null {
  if (startedAt === null) return null;
  const end = completedAt === null ? now : Date.parse(completedAt);
  return end - Date.parse(startedAt);
}

/**
 * A run as a list: every box of the drawing, the lead first, with the agents that fill it
 * by slot. A box nobody started yet has none.
 */
export function workflowRunBoxes(
  run: Pick<WorkflowRun, "agents" | "snapshot">,
): ReadonlyArray<{ readonly node: WorkflowAgentNode; readonly agents: WorkflowRunAgent[] }> {
  const agents = currentWorkflowAgents(run.agents);
  const boxes = run.snapshot.nodes.flatMap((node) =>
    node.kind === "agent"
      ? [
          {
            node,
            agents: agents
              .filter((agent) => agent.nodeId === node.id)
              .sort((a, b) => a.slot - b.slot),
          },
        ]
      : [],
  );
  const { rootNodeId } = run.snapshot;
  return [
    ...boxes.filter(({ node }) => node.id === rootNodeId),
    ...boxes.filter(({ node }) => node.id !== rootNodeId),
  ];
}
