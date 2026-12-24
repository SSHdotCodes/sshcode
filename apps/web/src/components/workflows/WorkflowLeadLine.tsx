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

/** What a run with no agents yet is doing, or how it ended before handing out work. */
function emptyRunLabel(status: WorkflowLeadSummary["status"]): string {
  return status === "completed" || status === "failed" || status === "cancelled"
    ? WORKFLOW_AGENT_STATUS_LABEL[status]
    : "Planning";
}

/** The screen-reader sentence for a lead's workflow line. */
export function workflowLeadLabel(summary: WorkflowLeadSummary): string {
  const { total, done, needs, running, failed } = workflowLeadCounts(summary.agents);
  if (total === 0)
    return `Workflow ${summary.name}, ${emptyRunLabel(summary.status).toLowerCase()}`;
  return [
    `Workflow ${summary.name}: ${done} of ${total} agents done`,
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
  const { total, done } = workflowLeadCounts(summary.agents);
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
      role="status"
      aria-label={workflowLeadLabel(summary)}
      className="flex min-w-0 flex-1 items-center gap-1.5"
    >
      <WorkflowIcon aria-hidden className="size-3 shrink-0 text-muted-foreground/70" />
      <span aria-hidden className="min-w-0 truncate text-muted-foreground">
        {summary.name}
      </span>
      {total === 0 ? (
        <span aria-hidden className="shrink-0 text-muted-foreground/60">
          {emptyRunLabel(summary.status)}
        </span>
      ) : (
        <>
          <span aria-hidden className="ms-auto flex h-1 w-12 shrink-0 gap-px">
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
