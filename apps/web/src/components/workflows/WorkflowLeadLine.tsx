import { usePrivacyLabel } from "../../hooks/usePrivacyMode";
import { WORKFLOW_AGENT_STATUS_LABEL } from "@t3tools/client-runtime/workflow-run";
import { WorkflowIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import type { WorkflowLeadSummary, WorkflowLineAgentStatus } from "./WorkflowRunChatsTracker";

/** Beyond this many agents the bar shows shares of the run instead of one segment each. */
const MAX_SEGMENTS = 12;

/** Bar order: work done first, then what needs you, what runs, what waits, what's left. */
const ORDER: ReadonlyArray<WorkflowLineAgentStatus> = [
  "completed",
  "needs",
  "running",
  "waiting",
  "pending",
  "planned",
  "failed",
  "interrupted",
  "cancelled",
];

const SEGMENT_CLASS: Record<WorkflowLineAgentStatus, string> = {
  completed: "bg-emerald-500/80",
  needs: "bg-amber-500",
  running: "bg-primary",
  waiting: "bg-primary/45",
  pending: "bg-muted-foreground/20",
  planned: "bg-muted-foreground/20",
  failed: "bg-destructive/80",
  interrupted: "bg-muted-foreground/40",
  cancelled: "bg-muted-foreground/40",
};

export function workflowLeadCounts(agents: ReadonlyArray<WorkflowLineAgentStatus>) {
  const count = (status: WorkflowLineAgentStatus) => agents.filter((s) => s === status).length;
  return {
    total: agents.length,
    done: count("completed"),
    needs: count("needs"),
    running: count("running") + count("waiting"),
    failed: count("failed"),
  };
}

/** An unfinished progress bar alone would make a stopped run look live. */
function runLabel({ status, agents }: WorkflowLeadSummary): string | null {
  if (status === "failed" || status === "cancelled") return WORKFLOW_AGENT_STATUS_LABEL[status];
  if (agents.length > 0) return null;
  return status === "completed" ? WORKFLOW_AGENT_STATUS_LABEL[status] : "Planning";
}

/** The screen-reader sentence for a lead's workflow line. */
export function workflowLeadLabel(
  summary: WorkflowLeadSummary,
  displayName = summary.name,
): string {
  if (summary.incomplete)
    return `Workflow ${displayName}, incomplete. Required agents did not start.`;
  const { total, done, needs, running, failed } = workflowLeadCounts(summary.agents);
  const label = runLabel(summary);
  const name = `Workflow ${displayName}${label ? `, ${label.toLowerCase()}` : ""}`;
  if (total === 0) return name;
  return [
    `${name}: ${done} of ${total} ${total === 1 ? "agent" : "agents"} done`,
    needs > 0 ? `${needs} need you` : null,
    running > 0 ? `${running} working` : null,
    failed > 0 ? `${failed} failed` : null,
  ]
    .filter(Boolean)
    .join(", ");
}

/**
 * A lead chat's line under its title: the workflow's name and a slim bar with one segment
 * per agent (done, needs you, working, waiting, not started, failed), then done/total.
 */
export function WorkflowLeadLine({ summary }: { readonly summary: WorkflowLeadSummary }) {
  const name = usePrivacyLabel()("Task", summary.name, summary.name);
  const { total, done } = workflowLeadCounts(summary.agents);
  const label = runLabel(summary);
  // Segments carry no identity of their own: the nth segment of a status keeps its key.
  const segments = ORDER.flatMap((status) =>
    summary.agents
      .filter((s) => s === status)
      .map((_, nth) => ({ status, key: `${status}:${nth}` })),
  );
  const groups = ORDER.map((status) => ({
    status,
    count: summary.agents.filter((s) => s === status).length,
  })).filter((group) => group.count > 0);
  return (
    <span
      role="img"
      aria-label={workflowLeadLabel(summary, name)}
      className="@container/lead flex min-w-0 flex-1 items-center gap-1.5"
    >
      <WorkflowIcon
        aria-hidden
        className="hidden size-3 shrink-0 text-muted-foreground/70 @min-[7rem]/lead:block"
      />
      <span
        aria-hidden
        className="hidden min-w-0 truncate text-muted-foreground @min-[7rem]/lead:block"
      >
        {name}
      </span>
      {summary.incomplete ? (
        <span aria-hidden className="max-w-full shrink-0 truncate text-warning-foreground">
          Incomplete
        </span>
      ) : label !== null ? (
        <span aria-hidden className="max-w-full shrink-0 truncate text-muted-foreground">
          {label}
          {total > 0 ? ` ${done}/${total}` : null}
        </span>
      ) : (
        <>
          <span aria-hidden className="ms-auto flex h-1 w-12 min-w-0 gap-px">
            {total <= MAX_SEGMENTS
              ? segments.map((segment) => (
                  <span
                    key={segment.key}
                    className={cn("h-full flex-1 rounded-xs", SEGMENT_CLASS[segment.status])}
                  />
                ))
              : groups.map((group) => (
                  <span
                    key={group.status}
                    style={{ flexGrow: group.count }}
                    className={cn("h-full basis-0 rounded-xs", SEGMENT_CLASS[group.status])}
                  />
                ))}
          </span>
          <span aria-hidden className="shrink-0 tabular-nums text-muted-foreground/70">
            {done}/{total}
          </span>
        </>
      )}
    </span>
  );
}
