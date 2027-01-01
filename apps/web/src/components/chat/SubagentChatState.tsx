import {
  connectionWorkLabel,
  connectionWorkStatus,
  type EnvironmentConnectionPhase,
} from "@t3tools/client-runtime/connection";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  SUBAGENT_NEEDS,
  SUBAGENT_WAITS_ON_LEAD,
  subagentNeedsYou,
} from "@t3tools/client-runtime/state/subagent-display";
import { subagentWaitsOn } from "@t3tools/client-runtime/state/threads";
import { type EnvironmentId, isTerminalRunStatus, type ThreadId } from "@t3tools/contracts";
import { memo } from "react";

import { cn } from "~/lib/utils";
import { useThreadShell } from "../../state/entities";
import { useEnvironment } from "../../state/environments";
import { RelativeTimeLabel } from "../RelativeTimeLabel";
import { AgentElapsed } from "./AgentElapsed";

interface SubagentChatStateLabel {
  readonly label: string;
  readonly tone: "needs-you" | "working" | "failed" | "plain";
  /** When the current work began, while it runs. */
  readonly since: string | null;
  /** When the last work ended. */
  readonly at: string | null;
}

/** What a subagent's own chat says about it in the header, in the words its card uses. */
export function subagentChatState(
  shell: Pick<EnvironmentThreadShell, "latestRun" | "runtime" | "source">,
  phase?: EnvironmentConnectionPhase,
): SubagentChatStateLabel | null {
  const needs = subagentNeedsYou(shell.source);
  if (needs !== null)
    return { label: SUBAGENT_NEEDS[needs], tone: "needs-you", since: null, at: null };
  if (subagentWaitsOn(shell.source) === "lead")
    return { label: SUBAGENT_WAITS_ON_LEAD, tone: "plain", since: null, at: null };
  const run = shell.latestRun;
  if (run === null) return null;
  const recovery = shell.source.limitRecovery;
  if (recovery?.autoResume && recovery.delegated && recovery.runId === run.runId)
    return { label: "Paused", tone: "plain", since: null, at: null };
  const since = run.startedAt ?? run.requestedAt;
  const work = (
    label: "Running" | "Waiting" | "Starting",
    started = since,
  ): SubagentChatStateLabel => {
    const away = connectionWorkStatus(phase);
    return away === null
      ? { label, tone: label === "Running" ? "working" : "plain", since: started, at: null }
      : { label: connectionWorkLabel(away), tone: "plain", since: null, at: null };
  };
  if (!isTerminalRunStatus(run.status))
    return work(
      run.status === "running" ? "Running" : run.status === "waiting" ? "Waiting" : "Starting",
    );
  // Its turn ended, and a command or subagent of its own still runs.
  if (shell.runtime?.waitingOnBackgroundWork || shell.runtime?.status === "idle")
    return work(
      "Waiting",
      shell.source.backgroundWaitStartedAt ?? shell.runtime.activityStartedAt ?? since,
    );
  // Its turn failed and is about to be tried again by itself.
  if (run.status === "failed" && shell.runtime?.retryAt !== undefined) return work("Running");
  return run.status === "failed"
    ? { label: "Failed", tone: "failed", since: null, at: run.completedAt }
    : {
        label: run.status === "completed" ? "Finished" : "Stopped",
        tone: "plain",
        since: null,
        at: run.completedAt,
      };
}

/** A subagent's state and time beside its name, so the chat answers "how far" without scrolling. */
export function SubagentChatState(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const shell = useThreadShell(scopeThreadRef(props.environmentId, props.threadId));
  const phase = useEnvironment(props.environmentId)?.connection.phase;
  const state = shell === null ? null : subagentChatState(shell, phase);
  // The shell changes with every step; the words beside the title rarely do.
  return state === null ? null : <SubagentChatStateText {...state} />;
}

export const SubagentChatStateText = memo(function SubagentChatStateText({
  label,
  tone,
  since,
  at,
}: SubagentChatStateLabel) {
  return (
    <span
      data-subagent-chat-state
      className={cn(
        "shrink-0 whitespace-nowrap text-xs text-muted-foreground tabular-nums",
        tone === "working" && "text-info-foreground",
        tone === "needs-you" && "font-medium text-warning-foreground",
        tone === "failed" && "text-destructive",
      )}
    >
      {label}
      {since === null ? null : (
        <span className="text-muted-foreground">
          {" · "}
          <AgentElapsed
            compact
            agent={{ status: "running", startedAt: since, completedAt: null }}
          />
        </span>
      )}
      {at === null ? null : (
        <span className="text-muted-foreground">
          {" "}
          <RelativeTimeLabel at={at} />
        </span>
      )}
    </span>
  );
});
