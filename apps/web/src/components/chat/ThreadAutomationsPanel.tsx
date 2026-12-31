import { usePrivacyLabel } from "../../hooks/usePrivacyMode";
import { useAtomValue } from "@effect/atom-react";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { useNavigate } from "@tanstack/react-router";
import { CalendarClockIcon, PencilIcon, PlayIcon, Settings2Icon } from "lucide-react";
import { useState } from "react";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  SCHEDULE_PAUSE_QUESTION,
  type ScheduledTask,
  type ThreadId,
} from "@t3tools/contracts";
import {
  isFinishedOnceTask,
  scheduledTaskRunAction,
} from "@t3tools/client-runtime/scheduled-message";
import { HELD_BOT_ROUTINE } from "@t3tools/client-runtime/scheduled-task-history";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";

import {
  ThreadDetailsFoldBody,
  ThreadDetailsSection,
  ThreadDetailsShowMore,
} from "./ThreadDetailsSection";
import { cn } from "../../lib/utils";
import {
  missedRunLabel,
  nextRunLabel,
  pastLabel,
  scheduleLabel,
} from "../settings/scheduledTasksSettings.logic";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { groupThreadAutomations, threadAutomationStatus } from "./threadAutomations.logic";
import { useThreadDetailsFold } from "./threadDetailsFolds";
import { useNowMinute } from "../../hooks/useNowMinute";
import { usePrimarySettings } from "../../hooks/useSettings";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { runScheduleOnce } from "../../state/sendOnce";
import { useAtomCommand } from "../../state/use-atom-command";

import { readEnvironmentScope } from "../../state/session";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
} from "./threadDetailsPanelStyles";

// A finished chat can keep hundreds of one-time tasks; the fold pages through them.
const FOLDED_INITIAL_COUNT = 6;
const FOLDED_PAGE_COUNT = 12;

// The scheduler knows whether it sent the message. The agent's outcome is in run history.
function deliveryLabel(task: ScheduledTask, nowMs: number) {
  if (task.lastRunStatus === "never") return null;
  if (task.lastRunStatus === "running") return "Sending";
  const sent = task.lastRunHeldByBot
    ? HELD_BOT_ROUTINE
    : task.lastRunStatus === "succeeded"
      ? "Last sent"
      : "Couldn't send";
  return task.lastRunAt ? `${sent} ${pastLabel(task.lastRunAt, nowMs)}` : sent;
}

// Shown on hover or keyboard focus, and always where there is no hover. Zero width
// rather than hidden, so the controls stay in the tab order.
const ROW_CONTROLS_CLASS =
  "flex w-0 items-center gap-1 overflow-hidden opacity-0 group-hover:w-auto group-hover:overflow-visible group-hover:opacity-100 group-focus-within:w-auto group-focus-within:overflow-visible group-focus-within:opacity-100 [@media(hover:none)]:w-auto [@media(hover:none)]:overflow-visible [@media(hover:none)]:opacity-100";

/**
 * Thread details panel section listing the automations (scheduled tasks) bound
 * to this thread. Fed by the live scheduled-task subscription, so run status
 * and next-run times update as the scheduler works — no manual refresh.
 * Shows what needs the owner, what is running, and the next event; the rest
 * waits behind the section's fold. Renders nothing when the thread has no
 * bound automations.
 */
export function ThreadAutomationsPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const privateLabel = usePrivacyLabel();
  const canOperate = useAtomValue(
    serverEnvironment.runScheduledTaskNow.permissionAtom(props.environmentId),
  );
  const tasksQuery = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId: props.environmentId, input: {} }),
  );
  const setTaskEnabled = useAtomCommand(serverEnvironment.setScheduledTaskEnabled, {
    label: "thread automation toggle",
  });
  const runTaskNow = useAtomCommand(serverEnvironment.runScheduledTaskNow, {
    label: "thread automation run now",
  });
  const navigate = useNavigate();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);
  // Minute ticks let a paused one-time task leave once its time passes.
  const nowMs = Date.parse(`${useNowMinute()}:00Z`);

  const [foldOpen, toggleFold] = useThreadDetailsFold("automations");
  const [foldedVisibleCount, setFoldedVisibleCount] = useState(FOLDED_INITIAL_COUNT);
  const boundTasks = (tasksQuery.data?.tasks ?? []).filter(
    (task) => task.threadId === props.threadId,
  );
  const { shown, folded, foldLabel } = groupThreadAutomations(boundTasks, nowMs);
  // A load error must not look like "no automations" — this thread may have
  // tasks whose controls would silently vanish. Only hide the section when we
  // positively know there is nothing bound to it.
  if (tasksQuery.error === null && boundTasks.length === 0) return null;

  const reportFailure = (title: string, error: unknown) => {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description: error instanceof Error ? error.message : String(error),
      }),
    );
  };

  const toggleEnabled = async (task: ScheduledTask, enabled: boolean) => {
    if (
      busyTaskId !== null ||
      !readEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope)
    )
      return;
    setBusyTaskId(task.id);
    // Partial update: only the enabled flag changes, so a toggle can never
    // revert concurrent edits made to the task elsewhere.
    const result = await setTaskEnabled({
      environmentId: props.environmentId,
      input: { id: task.id, enabled },
    });
    setBusyTaskId(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      reportFailure("Could not update scheduled task", squashAtomCommandFailure(result));
    }
  };

  const runNow = async (task: ScheduledTask) => {
    const action = scheduledTaskRunAction(task);
    if (
      action === null ||
      action.done ||
      busyTaskId !== null ||
      !readEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope)
    )
      return;
    setBusyTaskId(task.id);
    const result = await runScheduleOnce(props.environmentId, task.id, (input) =>
      runTaskNow({ environmentId: props.environmentId, input }),
    );
    setBusyTaskId(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      reportFailure("Could not run scheduled task", squashAtomCommandFailure(result));
    }
  };

  const row = (task: ScheduledTask) => {
    const title = privateLabel("Task", task.id, task.title);
    const status = threadAutomationStatus(task, nowMs);
    const schedule = scheduleLabel(task.schedule, timestampFormat, task.nextRunAt);
    const delivery = deliveryLabel(task, nowMs);
    const missed = missedRunLabel(task, timestampFormat, nowMs);
    const finished = isFinishedOnceTask(task, nowMs);
    const runAction = scheduledTaskRunAction(task);
    return (
      <li
        key={task.id}
        className={cn(
          "group flex h-8 items-center rounded-lg [@media(hover:none)]:h-auto [@media(hover:none)]:py-1.5",
          THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
        )}
      >
        <span className="relative inline-flex size-4 shrink-0 items-center justify-center">
          <CalendarClockIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} />
          {status.tone === "quiet" ? null : (
            <span
              className={cn(
                "absolute -right-1 -top-1 size-1.5 rounded-full",
                status.tone === "attention" ? "bg-warning" : "bg-info",
              )}
              aria-hidden
            />
          )}
        </span>
        <Tooltip>
          <TooltipTrigger delay={200} render={<div className="min-w-0 flex-1" />}>
            <span className="block truncate text-sm font-medium text-foreground/80">{title}</span>
            {/* Touch has no hover to swap the time for the controls: it reads on a second line. */}
            <span className="hidden truncate text-2xs text-muted-foreground [@media(hover:none)]:block">
              {status.label ? `${status.label} · ${schedule}` : schedule}
            </span>
          </TooltipTrigger>
          <TooltipPopup side="left">
            <div className="flex flex-col gap-0.5">
              <span className="text-foreground">{title}</span>
              <span className="text-muted-foreground">
                {schedule}
                {task.enabled ? "" : " · paused"}
              </span>
              {task.enabled && task.nextRunAt ? (
                <span className="text-muted-foreground">{nextRunLabel(task.nextRunAt, nowMs)}</span>
              ) : null}
              {delivery ? <span className="text-muted-foreground">{delivery}</span> : null}
              {missed ? <span className="text-warning-foreground">{missed}</span> : null}
              {task.enabled && task.pauseQuestion && !task.pauseQuestion.keepsRunning ? (
                <span className="text-muted-foreground">{SCHEDULE_PAUSE_QUESTION}</span>
              ) : null}
              {task.lastRunStatus === "failed" && task.lastRunError ? (
                <span className="text-warning-foreground">{task.lastRunError}</span>
              ) : null}
            </div>
          </TooltipPopup>
        </Tooltip>
        <div className="flex shrink-0 items-center">
          <span
            className={cn(
              "text-2xs tabular-nums group-hover:hidden group-focus-within:hidden [@media(hover:none)]:hidden",
              status.tone === "attention" ? "text-warning-foreground" : "text-muted-foreground",
            )}
          >
            {status.label}
          </span>
          <div className={ROW_CONTROLS_CLASS}>
            <Tooltip>
              <TooltipTrigger
                render={
                  <ThreadDetailsControl
                    size="icon-xs"
                    variant="ghost"
                    part="icon"
                    aria-label={`Edit ${title}`}
                    onClick={() =>
                      void navigate({
                        to: "/settings/scheduled-tasks",
                        search: { environmentId: props.environmentId, taskId: task.id },
                      })
                    }
                  >
                    <PencilIcon className="size-3.5" />
                  </ThreadDetailsControl>
                }
              />
              <TooltipPopup>Edit scheduled task</TooltipPopup>
            </Tooltip>
            {/* A webhook task runs from its URL; there is no request to run it with. */}
            {runAction === null ? null : (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <ThreadDetailsControl
                      size="icon-xs"
                      variant="ghost"
                      part="icon"
                      aria-label={`Run ${title} now`}
                      disabled={
                        !canOperate ||
                        busyTaskId !== null ||
                        task.lastRunStatus === "running" ||
                        runAction.done
                      }
                      onClick={() => void runNow(task)}
                    >
                      <PlayIcon className="size-3.5" />
                    </ThreadDetailsControl>
                  }
                />
                <TooltipPopup>{runAction.label}</TooltipPopup>
              </Tooltip>
            )}
            {finished ? null : (
              <Switch
                size="sm"
                checked={task.enabled}
                disabled={!canOperate || busyTaskId !== null}
                aria-label={task.enabled ? `Pause ${title}` : `Resume ${title}`}
                onCheckedChange={(enabled) => void toggleEnabled(task, enabled)}
              />
            )}
          </div>
        </div>
      </li>
    );
  };

  return (
    <ThreadDetailsSection
      headingId="thread-details-automations-heading"
      title="Scheduled tasks"
      data-thread-automations-panel
      actions={
        <Tooltip>
          <TooltipTrigger
            render={
              <ThreadDetailsControl
                size="icon-xs"
                variant="ghost"
                part="icon"
                aria-label="Manage scheduled tasks"
                onClick={() =>
                  void navigate({
                    to: "/settings/scheduled-tasks",
                    search: { environmentId: props.environmentId },
                  })
                }
              >
                <Settings2Icon className="size-3.5" />
              </ThreadDetailsControl>
            }
          />
          <TooltipPopup>Manage scheduled tasks</TooltipPopup>
        </Tooltip>
      }
    >
      {tasksQuery.error !== null ? (
        <p className="px-2.5 py-1.5 text-2xs text-destructive">
          Could not load scheduled tasks: {tasksQuery.error}
        </p>
      ) : null}

      {shown.length > 0 ? <ul className="m-0 list-none p-0">{shown.map(row)}</ul> : null}
      {folded.length > 0 ? (
        <>
          <CollapsibleSectionHeader variant="panel" expanded={foldOpen} onClick={toggleFold}>
            {foldLabel}
            {!foldOpen && ` (${folded.length})`}
          </CollapsibleSectionHeader>
          {foldOpen ? (
            <ThreadDetailsFoldBody>
              <ul aria-label={foldLabel} className="m-0 list-none p-0">
                {folded.slice(0, foldedVisibleCount).map(row)}
              </ul>
              {folded.length > foldedVisibleCount ? (
                <ThreadDetailsShowMore
                  count={Math.min(folded.length - foldedVisibleCount, FOLDED_PAGE_COUNT)}
                  onClick={() => setFoldedVisibleCount((count) => count + FOLDED_PAGE_COUNT)}
                />
              ) : null}
            </ThreadDetailsFoldBody>
          ) : null}
        </>
      ) : null}
    </ThreadDetailsSection>
  );
}
