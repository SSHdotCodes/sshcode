import { copyHiddenField } from "~/lib/copyHiddenField";
import { usePrivacyLabel, usePrivateComputers, usePrivacyMode } from "../../hooks/usePrivacyMode";
import { findAcpApprovalModes } from "@t3tools/shared/acpComposer";
import { useNowMinuteMs } from "../../hooks/useNowMinute";
import { accountPinAfterPick } from "@t3tools/client-runtime/account-routes";
import { autoModelAvailable } from "@t3tools/client-runtime/auto-model";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { pendingThreadSearchJumpAtom } from "@t3tools/client-runtime/state/thread-search";
import { useConnectionIssue } from "../../state/presentation";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import {
  isFinishedOnceTask,
  openPauseQuestion,
  scheduledMessageUnavailableReason,
  scheduleSignInHint,
  scheduledTaskRunAction,
  splitScheduledTasks,
} from "@t3tools/client-runtime/scheduled-message";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import * as Equal from "effect/Equal";
import {
  ChevronDownIcon,
  CopyIcon,
  InboxIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  Trash2Icon,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  EnvironmentId,
  ModelSelection,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
  ProjectId,
  ScheduledTask,
  ScheduledTaskId,
  ScheduledTaskUpsertInput,
  ScheduledTaskWebhookDeliverySummary,
  ThreadId,
} from "@t3tools/contracts";
import {
  emptyPlaceholdersLabel,
  HELD_BOT_ROUTINE,
  scheduledTaskRunResult,
  webhookDeliveryTone,
  WEBHOOK_DELIVERY_OUTCOME_LABELS,
} from "@t3tools/client-runtime/scheduled-task-history";
import {
  deleteScheduledTaskQuestion,
  INTERVAL_LIMITS_UPDATE,
  INVALID_INTERVAL_HOURS,
  omitUnsupportedScheduleClears,
  SCHEDULED_TASK_AWAY,
  SCHEDULED_TASK_GONE,
  SCHEDULED_TASK_HOUR_FIELDS,
  SCHEDULED_TASK_LIMIT_HOURS,
  SCHEDULED_TASK_OVERNIGHT,
  SCHEDULED_TASK_RUN_MISSED,
  SCHEDULED_TASK_WEEK,
  SCHEDULED_TASK_WEEKDAY_LABELS as WEEKDAY_LABELS,
  SCHEDULED_TASK_WORKSPACE_LABELS,
  scheduledTaskFormProblem,
  scheduledTaskNameFromPrompt,
  scheduledTaskScheduleProblem,
  scheduledTaskHasWebhookSecret,
} from "@t3tools/client-runtime/scheduled-task-form";
import { DEFAULT_WEBHOOK_PROMPT } from "@t3tools/client-runtime/scheduled-task-webhook";
import {
  CommandId,
  MAX_WEBHOOK_DELIVERY_AGE_MINUTES,
  MIN_SCHEDULED_TASK_INTERVAL_MS,
  ProviderInstanceId,
  resolveEnvironmentMachineKind,
  SCHEDULE_PAUSE_QUESTION,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";

import { useEnvironmentSettings, usePrimarySettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import {
  applyProviderInstanceSettings,
  deriveProviderInstanceEntries,
  sortProviderInstanceEntries,
} from "../../providerInstances";
import { usePrimaryCloudLinkState } from "../../cloud/primaryCloudLinkState";
import { requestConfirmDialog } from "../../confirmDialog";
import { webhookAddress } from "@t3tools/client-runtime/webhook-address";
import { Link } from "@tanstack/react-router";
import { cn } from "../../lib/utils";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import {
  useEnvironment,
  useEnvironments,
  useEnvironmentDisplayBaseUrl,
  type EnvironmentPresentation,
} from "../../state/environments";
import { toastCommandFailure } from "../../state/commandFailureToast";
import { useProject, useProjects, useThreadShell } from "../../state/entities";
import { environmentThreadShells, useThreadDeletedInShell } from "../../state/threads";
import { useEnvironmentQuery } from "../../state/query";
import { vcsEnvironment } from "../../state/vcs";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { isUnconfirmed } from "@t3tools/client-runtime/state/send-once";
import { runScheduleOnce, sendOnce } from "../../state/sendOnce";
import { useAtomCommand } from "../../state/use-atom-command";
import { WorktreeBaseBranchPicker } from "../WorktreeBaseBranchPicker";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { AuthOrchestrationOperateScope, SCHEDULE_PAUSED_CHAT_DELETED } from "@t3tools/contracts";
import { readEnvironmentScope } from "~/state/session";
import { settingsProjectLabels } from "./settingsScopeAxis";
import { SettingsScopeProvider, useSettingsScope } from "./SettingsScopeContext";
import { clearRepeatedMessage, getRepeatedMessage, type RepeatedMessage } from "./repeatedMessage";
import {
  createNewTaskDraft,
  duplicateTaskDraft,
  repeatedMessageDraft,
  comparableTaskDraft,
  onceLabel,
  pastLabel,
  connectedFirst,
  lastRunAttention,
  runHistoryLabel,
  runHistoryGroups,
  scheduledRunJump,
  nextRunLabel,
  scheduledTaskOrder,
  scheduleLabel,
  matchesScheduledTaskScope,
  mergeTaskDraft,
  missedRunLabel,
  missingWebhookUrlText,
  scheduleFromDraft,
  scheduledTaskModelSelection,
  taskToDraft,
  type DraftState,
  type ScheduleMode,
  type WorkspaceMode,
  keepUnfinishedTask,
} from "./scheduledTasksSettings.logic";
import { Label } from "../ui/label";
import { ListState } from "../ui/list-state";
import { Menu, MenuTrigger, MenuPopup, MenuItem, MenuSeparator } from "../ui/menu";
import { ToggleGroup, Toggle } from "../ui/toggle-group";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { runtimeModeConfig, runtimeModeOptions } from "../chat/runtimeModeConfig";
import { Badge } from "../ui/badge";
import { Button, InlineButton } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
} from "./settingsLayout";
import { searchableSetting } from "./settingsSearch";

/** Labelled field: a caption sitting above its control. */
function Field({
  label,
  hint,
  htmlFor,
  children,
}: {
  label: string;
  hint?: string;
  htmlFor?: string;
  children: ReactNode;
}) {
  return (
    <div className="min-w-0 space-y-1.5">
      <Label className="flex items-baseline justify-between" htmlFor={htmlFor}>
        <span>{label}</span>
        {hint ? <span className="font-normal text-2xs text-muted-foreground">{hint}</span> : null}
      </Label>
      {children}
    </div>
  );
}

function splitModelKey(value: string): ModelSelection | null {
  const index = value.indexOf(":");
  if (index <= 0 || index === value.length - 1) return null;
  return {
    instanceId: ProviderInstanceId.make(value.slice(0, index)),
    model: value.slice(index + 1),
  };
}

export { scheduleLabel, relativeLabel } from "./scheduledTasksSettings.logic";

function statusVariant(status: ScheduledTask["lastRunStatus"]) {
  if (status === "failed") return "error";
  if (status === "succeeded") return "success";
  if (status === "running") return "info";
  return "outline";
}

export function ScheduledTasksSettings(target: {
  readonly repeatedMessageId?: string | undefined;
  readonly environmentId?: EnvironmentId;
  readonly taskId?: ScheduledTaskId | undefined;
}) {
  const { scope, environments: scoped, connectedEnvironments, environment } = useSettingsScope();
  const environments = usePrivateComputers(scoped);
  const { isReady, error, refresh } = useEnvironments();
  const [editor, setEditor] = useState<{
    environmentId: EnvironmentId;
    task: ScheduledTask | null;
    duplicate?: DraftState;
    duplicateDeletedChat?: boolean;
    repeated?: DraftState;
  } | null>(() => {
    const message = getRepeatedMessage(target.repeatedMessageId);
    if (target.taskId || message?.environmentId !== target.environmentId) return null;
    return (
      message && {
        environmentId: message.environmentId,
        task: null,
        repeated: repeatedMessageDraft(message),
      }
    );
  });
  useEffect(clearRepeatedMessage, []);
  const openForEdit = useCallback(
    (environmentId: EnvironmentId, task: ScheduledTask, action?: "duplicate") => {
      setEditor(
        action === "duplicate"
          ? {
              environmentId,
              task: null,
              duplicate: duplicateTaskDraft(task),
              duplicateDeletedChat: failedForDeletedChat(task),
            }
          : { environmentId, task },
      );
    },
    [],
  );
  const defaultEnvironment = environment ?? connectedEnvironments[0];
  const canCreate = useAtomValue(
    serverEnvironment.upsertScheduledTask.permissionAtom(defaultEnvironment?.environmentId ?? null),
  );
  return (
    <SettingsPageContainer className="gap-4">
      <SettingsSection
        {...searchableSetting("scheduled-tasks")}
        variant="plain"
        headerAction={
          <Button
            size="xs"
            variant="outline"
            disabled={!defaultEnvironment || !canCreate}
            onClick={() =>
              defaultEnvironment &&
              setEditor({ environmentId: defaultEnvironment.environmentId, task: null })
            }
          >
            <PlusIcon className="size-3" />
            New task
          </Button>
        }
      >
        {error ? (
          <SettingsRow
            title="Couldn't load computers"
            description={error}
            control={
              <Button size="sm" variant="outline" onClick={refresh}>
                Try again
              </Button>
            }
          />
        ) : scope.kind === "unavailable" ? (
          <SettingsSection title="Unavailable selection">
            <SettingsRow title={scope.message} />
          </SettingsSection>
        ) : environments.length === 0 ? (
          <SettingsSection title="Computers" hideTitle>
            <ListState
              loading={!isReady}
              title={isReady ? "No computers available" : "Loading scheduled tasks…"}
              description="Connect a computer to manage scheduled tasks."
            />
          </SettingsSection>
        ) : (
          <div className="space-y-8">
            {connectedFirst(environments).map((entry) => (
              <ScheduledTaskEnvironmentSection
                key={`${entry.environmentId}:${target.taskId ?? ""}`}
                environment={entry}
                showEnvironmentHeading={environments.length > 1}
                taskId={
                  (target.environmentId ?? defaultEnvironment?.environmentId) ===
                  entry.environmentId
                    ? target.taskId
                    : undefined
                }
                onEdit={openForEdit}
              />
            ))}
          </div>
        )}
      </SettingsSection>
      {editor ? (
        <ScheduledTaskEditorDialog
          key={`${editor.environmentId}:${editor.task?.id ?? "new"}`}
          initialEnvironmentId={editor.environmentId}
          task={editor.task}
          duplicate={editor.duplicate}
          duplicateDeletedChat={editor.duplicateDeletedChat}
          repeated={editor.repeated}
          onClose={() => setEditor(null)}
        />
      ) : null}
    </SettingsPageContainer>
  );
}

// Even a message folded under Finished can ask a question after delivery. Watch
// just the status of each scheduled run, including when several use one chat.
function useRunAttention(
  environmentId: EnvironmentId,
  tasks: readonly ScheduledTask[] | undefined,
) {
  const attention = useMemo(() => {
    const runs = (tasks ?? []).flatMap((task) => {
      const threadId = task.lastRunThreadId ?? (task.lastRunId && task.threadId);
      if (task.lastRunStatus !== "succeeded" || !threadId) return [];
      const shell = environmentThreadShells.threadShellAtom(
        scopeThreadRef(environmentId, threadId),
      );
      const label = Atom.map(shell, (chat) => {
        const runId = chat?.runtime?.activeRunId ?? chat?.latestRun?.runId;
        return task.lastRunId && task.lastRunId !== runId ? null : lastRunAttention(chat);
      });
      return [{ id: task.id, label }];
    });
    return Atom.make((get) => {
      const labels = new Map<ScheduledTaskId, string>();
      for (const { id, label } of runs) {
        const value = get(label);
        if (value) labels.set(id, value);
      }
      return labels;
    });
  }, [environmentId, tasks]);
  return useAtomValue(attention);
}

function ScheduledTaskEnvironmentSection({
  environment,
  showEnvironmentHeading,
  taskId,
  onEdit,
}: {
  readonly environment: EnvironmentPresentation;
  readonly showEnvironmentHeading: boolean;
  readonly taskId?: ScheduledTaskId | undefined;
  readonly onEdit: (
    environmentId: EnvironmentId,
    task: ScheduledTask,
    action?: "duplicate",
  ) => void;
}) {
  const { scope } = useSettingsScope();
  const name = usePrivacyLabel()("Computer", environment.environmentId, environment.label);
  const connected =
    environment.connection.phase === "connected" && environment.serverConfig !== null;
  const signIn = scheduleSignInHint(
    useConnectionIssue(environment.connection.phase === "error" ? environment.environmentId : null),
  );
  const tasksQuery = useEnvironmentQuery(
    connected
      ? serverEnvironment.scheduledTasksLive({
          environmentId: environment.environmentId,
          input: {},
        })
      : null,
  );
  const tasks = tasksQuery.data?.tasks.filter((task) =>
    matchesScheduledTaskScope(scope, environment.environmentId, task.projectId),
  );
  const nowMs = useNowMinuteMs();
  // Sorted once when the page opens: a switched, edited or just started task keeps its place under
  // the pointer, and one added since stands on top.
  const [order, setOrder] = useState<ReadonlyArray<ScheduledTaskId> | null>(null);
  const attention = useRunAttention(environment.environmentId, tasksQuery.data?.tasks);
  const needsLook = (task: ScheduledTask) => attention.has(task.id);
  if (order === null && tasksQuery.data)
    setOrder(scheduledTaskOrder(tasksQuery.data.tasks, needsLook));
  // A one-time message can be sent while its agent still needs an answer.
  const { scheduled, finished } = splitScheduledTasks(tasks ?? [], nowMs, needsLook);
  const listed = order
    ? [...scheduled].sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id))
    : scheduled;
  const [showFinished, setShowFinished] = useState(false);
  // A one-time task can move into or out of Finished while its history is open.
  const [historyId, setHistoryId] = useState<ScheduledTaskId | null>(null);
  const historyTask = historyId ? tasks?.find((task) => task.id === historyId) : null;
  const linkedTask = tasks?.find((task) => task.id === taskId);
  const openedLink = useRef(false);
  useEffect(() => {
    if (!openedLink.current && linkedTask) {
      openedLink.current = true;
      onEdit(environment.environmentId, linkedTask);
    }
  }, [environment.environmentId, linkedTask, onEdit]);
  return (
    <SettingsSection
      title={name}
      variant="plain"
      hideTitle={!showEnvironmentHeading}
      icon={
        <EnvironmentMachineIcon
          kind={resolveEnvironmentMachineKind(environment.serverConfig)}
          className="size-3.5"
        />
      }
    >
      {!connected ? (
        <SettingsRow
          title={signIn ? "Sign-in needed" : "Computer disconnected"}
          description={signIn ?? `Reconnect ${name} to view its scheduled tasks.`}
        />
      ) : tasksQuery.error ? (
        <SettingsRow
          title="Could not load scheduled tasks"
          description={tasksQuery.error}
          control={
            <Button size="sm" variant="outline" onClick={tasksQuery.refresh}>
              Try again
            </Button>
          }
        />
      ) : !tasks ? (
        <ListState title="Loading scheduled tasks…" loading />
      ) : (
        <>
          {taskId && !linkedTask ? (
            <SettingsRow
              title="Task unavailable"
              description="This task no longer exists or is outside the selected project scope."
              role="status"
            />
          ) : null}
          {tasks.length === 0 ? (
            <ListState
              title="No scheduled tasks"
              description={
                tasksQuery.data?.tasks.length === 0
                  ? "Choose New task to schedule work for later."
                  : "No tasks for this computer and project."
              }
            />
          ) : (
            <div className="divide-y divide-border/60 border-t border-border/60">
              {listed.map((task) => (
                <ScheduledTaskRow
                  key={task.id}
                  environmentId={environment.environmentId}
                  task={task}
                  attention={attention.get(task.id)}
                  finished={isFinishedOnceTask(task, nowMs)}
                  onHistory={setHistoryId}
                  onEdit={(action) => onEdit(environment.environmentId, task, action)}
                />
              ))}
              {finished.length > 0 ? (
                <button
                  type="button"
                  aria-expanded={showFinished}
                  onClick={() => setShowFinished(!showFinished)}
                  className="flex w-full items-center gap-2 px-3 py-3 text-left text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-4"
                >
                  Finished
                  <span className="text-xs tabular-nums">{finished.length}</span>
                  <ChevronDownIcon
                    aria-hidden
                    className={cn("ms-auto size-4 shrink-0", showFinished && "rotate-180")}
                  />
                </button>
              ) : null}
              {showFinished
                ? finished.map((task) => (
                    <ScheduledTaskRow
                      key={task.id}
                      environmentId={environment.environmentId}
                      task={task}
                      finished
                      onHistory={setHistoryId}
                      onEdit={(action) => onEdit(environment.environmentId, task, action)}
                    />
                  ))
                : null}
            </div>
          )}
          {historyTask ? (
            <ScheduledTaskHistoryDialog
              environmentId={environment.environmentId}
              task={historyTask}
              attention={attention.get(historyTask.id)}
              onClose={() => setHistoryId(null)}
            />
          ) : null}
        </>
      )}
    </SettingsSection>
  );
}

// A chat absent from this window may still be loading. Only the server can confirm deletion.
// Retrying a task that's already paused reports the failure without the pause prefix.
function failedForDeletedChat(task: ScheduledTask | null) {
  return (
    task?.lastRunStatus === "failed" &&
    (task.lastRunError === SCHEDULE_PAUSED_CHAT_DELETED ||
      task.lastRunError === "Its chat was deleted.")
  );
}

export function ScheduledTaskRow({
  environmentId,
  task: listedTask,
  attention,
  finished = false,
  onHistory,
  onEdit,
}: {
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask;
  readonly attention?: string | undefined;
  /** A one-time task that is over: there is nothing left to switch on or off. */
  readonly finished?: boolean;
  readonly onHistory: (id: ScheduledTaskId) => void;
  readonly onEdit: (action?: "duplicate") => void;
}) {
  // The list can skip a switch change entirely when another window reverses it.
  // Use the receipt only while the list still has the revision the switch was changed on.
  // Any other revision is newer, also when the computer's clock was set back in between.
  const [receipt, setReceipt] = useState<{ task: ScheduledTask; replaces: string } | null>(null);
  const task =
    receipt?.task.id === listedTask.id &&
    receipt.replaces === listedTask.updatedAt &&
    receipt.task.updatedAt !== listedTask.updatedAt
      ? receipt.task
      : listedTask;
  if (receipt && task === listedTask) setReceipt(null);
  const nowMs = useNowMinuteMs();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const privateLabel = usePrivacyLabel();
  const hidden = usePrivacyMode();
  const title = privateLabel("Task", task.id, task.title);
  const targetChat = useThreadShell(
    task.threadId ? scopeThreadRef(environmentId, task.threadId) : null,
  );
  const targetChatName =
    targetChat && targetChat.title
      ? privateLabel("Chat", targetChat.id ?? task.threadId ?? "", targetChat.title)
      : null;
  // The chat its latest run started, while it still opens.
  const startedChat = useThreadShell(
    task.lastRunThreadId ? scopeThreadRef(environmentId, task.lastRunThreadId) : null,
  );
  const runChat = startedChat ?? (attention ? targetChat : null);
  const failedRunAttention = attention === "Last run failed";
  const openRunChat = runChat ? (
    <Link to="/$environmentId/$threadId" params={{ environmentId, threadId: runChat.id }} />
  ) : undefined;
  const project = useProject(task.threadId ? null : { environmentId, projectId: task.projectId });
  const targetChatDeletedInShell = useThreadDeletedInShell(
    task.threadId && !targetChat ? scopeThreadRef(environmentId, task.threadId) : null,
  );
  const deletedChat =
    task.threadId !== null &&
    (targetChat?.deletedAt != null ||
      (!targetChat && (failedForDeletedChat(task) || targetChatDeletedInShell)));
  let place = "";
  if (deletedChat) place = " · Chat deleted";
  else if (targetChatName)
    place = ` · In ${targetChatName}${targetChat?.archivedAt != null ? " (archived)" : ""}`;
  else if (task.threadId) {
    place =
      task.schedule.type === "once" && task.schedule.prepareWorkspace
        ? " · In draft chat"
        : " · Chat unavailable";
  } else if (project?.title)
    place = ` · New chat in ${privateLabel("Project", project.id, project.title)}`;
  const canOperate = useAtomValue(
    serverEnvironment.upsertScheduledTask.permissionAtom(environmentId),
  );
  const [busy, setBusy] = useState(false);
  const [deliveriesOpen, setDeliveriesOpen] = useState(false);
  const isWebhook = task.schedule.type === "webhook";
  const runAction = scheduledTaskRunAction(task);
  const toggle = useAtomCommand(serverEnvironment.setScheduledTaskEnabled, {
    label: "scheduled task enabled",
  });
  const run = useAtomCommand(serverEnvironment.runScheduledTaskNow, {
    label: "scheduled task run now",
  });
  const remove = useAtomCommand(serverEnvironment.deleteScheduledTask, {
    label: "scheduled task delete",
  });
  const [pickedEnabled, setPickedEnabled] = useState<boolean | null>(null);
  const question = openPauseQuestion(task);
  const act = async (action: "toggle" | "pause" | "run" | "delete") => {
    if (busy || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    if (action === "delete") {
      const question = deleteScheduledTaskQuestion({ title, schedule: task.schedule });
      const message = `${question.title}\n${question.message}`;
      const confirmed =
        (await requestConfirmDialog(message, { variant: "destructive" })) ??
        window.confirm(message);
      if (!confirmed) return;
    }
    setBusy(true);
    const enabled = action === "toggle" ? !task.enabled : false;
    const switches = action === "toggle" || action === "pause";
    if (switches) setPickedEnabled(enabled);
    const result = switches
      ? await toggle({
          environmentId,
          input: {
            id: task.id,
            enabled,
            ...(action === "pause" ? { pauseQuestionId: question?.id } : {}),
          },
        })
      : action === "run"
        ? await runScheduleOnce(environmentId, task.id, (input) => run({ environmentId, input }))
        : await remove({
            environmentId,
            input: { id: task.id, expectedEditMark: task.editMark },
          });
    setBusy(false);
    if (switches) {
      setPickedEnabled(null);
      if (result._tag === "Success" && "task" in result.value)
        setReceipt({ task: result.value.task, replaces: listedTask.updatedAt });
    }
    toastCommandFailure(result, `Could not ${switches ? "update" : action} scheduled task`, {
      unconfirmed:
        action === "run"
          ? "Check run history before trying again."
          : "Check the task before trying again.",
    });
  };
  const missed = missedRunLabel(task, timestampFormat, nowMs);
  const next = !task.enabled
    ? "Paused"
    : isWebhook
      ? "Listening"
      : nextRunLabel(task.nextRunAt, nowMs);
  return (
    <article className="space-y-0.5 px-3 py-2 text-xs wrap-anywhere text-muted-foreground sm:px-4">
      <div className="flex items-center justify-between gap-3">
        <h3 className="min-w-0 text-sm font-medium text-foreground">{title}</h3>
        <div className="flex shrink-0 items-center gap-2">
          {finished ? null : (
            <Switch
              checked={pickedEnabled ?? task.enabled}
              disabled={busy || !canOperate}
              aria-label={`Enable ${title}`}
              onCheckedChange={() => void act("toggle")}
            />
          )}
          <Menu>
            <MenuTrigger
              render={
                <Button
                  size="icon-sm"
                  variant="ghost"
                  disabled={busy}
                  aria-label={`Actions for ${title}`}
                />
              }
            >
              <MoreHorizontalIcon className="size-4" />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem disabled={!canOperate} onClick={() => onEdit()}>
                <PencilIcon />
                Edit
              </MenuItem>
              <MenuItem disabled={!canOperate} onClick={() => onEdit("duplicate")}>
                <CopyIcon />
                Duplicate
              </MenuItem>
              {runAction === null ? (
                <MenuItem disabled={!canOperate} onClick={() => setDeliveriesOpen(true)}>
                  <InboxIcon />
                  Deliveries
                </MenuItem>
              ) : (
                <MenuItem disabled={!canOperate || runAction.done} onClick={() => void act("run")}>
                  <PlayIcon />
                  {runAction.label}
                </MenuItem>
              )}
              <MenuItem onClick={() => onHistory(task.id)}>
                <InboxIcon />
                Run history
              </MenuItem>
              <MenuSeparator />
              <MenuItem disabled={!canOperate} onClick={() => void act("delete")}>
                <Trash2Icon />
                Delete
              </MenuItem>
            </MenuPopup>
          </Menu>
          {deliveriesOpen ? (
            <WebhookDeliveriesDialog
              environmentId={environmentId}
              task={task}
              onClose={() => setDeliveriesOpen(false)}
            />
          ) : null}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {finished && task.schedule.type === "once" ? (
          <span>
            {task.lastRunHeldByBot
              ? `${HELD_BOT_ROUTINE} · ${onceLabel(task.lastRunAt ?? task.schedule.runAt, timestampFormat, nowMs)}`
              : task.lastRunStatus === "succeeded"
                ? failedRunAttention
                  ? onceLabel(task.lastRunAt ?? task.schedule.runAt, timestampFormat, nowMs)
                  : `Sent ${onceLabel(task.lastRunAt ?? task.schedule.runAt, timestampFormat, nowMs)}`
                : `Paused before it ran · ${onceLabel(task.schedule.runAt, timestampFormat, nowMs)}`}
            {place}
          </span>
        ) : (
          <span>
            <span className={cn(task.enabled && "font-medium text-foreground")}>{next}</span>
            {" · "}
            {scheduleLabel(task.schedule, timestampFormat, task.nextRunAt)}
            {place}
            {task.lastRunStatus === "failed" ? (
              <>
                {" · "}
                <span className="text-destructive">
                  {task.lastRunAt
                    ? `Last run failed ${pastLabel(task.lastRunAt, nowMs)}`
                    : "Last run failed"}
                </span>
              </>
            ) : task.lastRunHeldByBot ? (
              ` · ${HELD_BOT_ROUTINE}`
            ) : task.lastRunStatus === "succeeded" && task.lastRunAt && !failedRunAttention ? (
              <>
                {" · "}
                {openRunChat && !attention ? (
                  <InlineButton tone="muted" render={openRunChat}>
                    Last sent {pastLabel(task.lastRunAt, nowMs)}
                  </InlineButton>
                ) : (
                  `Last sent ${pastLabel(task.lastRunAt, nowMs)}`
                )}
              </>
            ) : null}
          </span>
        )}
        {task.lastRunStatus === "running" ? (
          <Badge size="sm" variant={statusVariant(task.lastRunStatus)}>
            Starting
          </Badge>
        ) : null}
        {/* Why it could not start. A run that went well since then makes an old reason untrue. */}
        {task.lastRunError && task.lastRunStatus !== "succeeded" && !deletedChat ? (
          <span className="text-destructive">
            {hidden ? "The last run failed." : task.lastRunError}
          </span>
        ) : null}
        {missed ? <span className="text-warning-foreground">{missed}</span> : null}
        {attention ? (
          <span
            className={cn(
              "flex items-center gap-x-2",
              failedRunAttention ? "text-destructive" : "text-warning-foreground",
            )}
          >
            {attention}
            {failedRunAttention && task.lastRunAt ? ` ${pastLabel(task.lastRunAt, nowMs)}` : null}
            <InlineButton render={openRunChat}>Open chat</InlineButton>
          </span>
        ) : null}
      </div>
      {/* A short message without a name of its own is already the title. */}
      {task.prompt.trim() === task.title ? null : (
        <p className="line-clamp-2 leading-normal">{task.prompt}</p>
      )}
      {question === undefined ? null : (
        <div className="flex flex-wrap items-center gap-x-2 text-warning-foreground">
          {SCHEDULE_PAUSE_QUESTION}
          <InlineButton
            aria-label={`Pause ${title}`}
            disabled={busy || !canOperate}
            onClick={() => void act("pause")}
          >
            Pause
          </InlineButton>
        </div>
      )}
    </article>
  );
}

function ScheduledTaskHistoryDialog({
  environmentId,
  task,
  attention,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask;
  readonly attention: string | undefined;
  readonly onClose: () => void;
}) {
  const hidden = usePrivacyMode();
  const title = usePrivacyLabel()("Task", task.id, task.title);
  const nowMs = useNowMinuteMs();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const [before, setBefore] = useState<CommandId | undefined>();
  const history = useEnvironmentQuery(
    serverEnvironment.scheduledTaskRuns({
      environmentId,
      input: { id: task.id, before, limit: 50 },
    }),
  );
  // An answer changes only the chat. Refresh the latest page before the next poll.
  const refresh = history.refresh;
  const previousAttention = useRef(attention);
  useEffect(() => {
    if (previousAttention.current === attention) return;
    previousAttention.current = attention;
    if (!before) refresh();
  }, [attention, before, refresh]);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Run history · {title}</DialogTitle>
          <DialogDescription>
            When each message went out and how the agent finished.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {history.error ? (
            <p className="text-sm text-destructive">
              {hidden ? "Could not load run history." : history.error}
            </p>
          ) : null}
          {!history.data && !history.error ? (
            <ListState loading size="compact" title="Loading history…" />
          ) : null}
          {history.data?.runs.length === 0 ? (
            <ListState
              size="compact"
              title="No runs yet"
              description="The first run will appear here."
            />
          ) : null}
          {runHistoryGroups(history.data?.runs ?? []).map((group) => (
            <section key={group.title} className="not-first:mt-4">
              {group.title ? (
                <h3 className="text-xs font-medium text-muted-foreground">{group.title}</h3>
              ) : null}
              <div className="divide-y divide-border/50">
                {group.runs.map((run) => (
                  <div
                    key={run.id}
                    className="flex min-h-12 flex-wrap items-center justify-between gap-2 py-2.5 text-sm"
                  >
                    <div>
                      <p className="font-medium text-foreground">
                        {runHistoryLabel(run, timestampFormat, nowMs)}
                      </p>
                      <p
                        className={cn(
                          "text-xs",
                          run.needs
                            ? "text-warning-foreground"
                            : run.runStatus === "failed"
                              ? "text-destructive"
                              : "text-muted-foreground",
                        )}
                      >
                        {scheduledTaskRunResult(run)}
                      </p>
                      {run.error ? (
                        <p className="text-xs text-destructive">
                          {hidden ? "The run failed." : run.error}
                        </p>
                      ) : null}
                    </div>
                    {run.threadId ? (
                      <Button
                        variant="outline"
                        size="sm"
                        render={
                          <Link
                            to="/$environmentId/$threadId"
                            params={{ environmentId, threadId: run.threadId }}
                            onClick={(event) => {
                              if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
                                return;
                              appAtomRegistry.set(
                                pendingThreadSearchJumpAtom,
                                scheduledRunJump(environmentId, run),
                              );
                            }}
                          />
                        }
                      >
                        Open chat
                      </Button>
                    ) : null}
                  </div>
                ))}
              </div>
            </section>
          ))}
          <div className="mt-4 flex gap-2">
            {before ? (
              <Button variant="outline" size="sm" onClick={() => setBefore(undefined)}>
                Latest
              </Button>
            ) : null}
            {history.data?.nextCursor ? (
              <Button
                variant="outline"
                size="sm"
                onClick={() => setBefore(history.data!.nextCursor!)}
              >
                Older
              </Button>
            ) : null}
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}

function WebhookDeliveriesDialog({
  environmentId,
  task,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask;
  readonly onClose: () => void;
}) {
  const hidden = usePrivacyMode();
  const title = usePrivacyLabel()("Task", task.id, task.title);
  const nowMs = useNowMinuteMs();
  const deliveriesQuery = useEnvironmentQuery(
    serverEnvironment.scheduledTaskWebhookDeliveries({ environmentId, input: { id: task.id } }),
  );
  const [selectedId, setSelectedId] = useState<ScheduledTaskWebhookDeliverySummary["id"] | null>(
    null,
  );
  const selectedQuery = useEnvironmentQuery(
    selectedId === null
      ? null
      : serverEnvironment.scheduledTaskWebhookDelivery({
          environmentId,
          input: { id: task.id, deliveryId: selectedId },
        }),
  );
  const deliveries = deliveriesQuery.data?.deliveries ?? null;
  const selected = selectedQuery.data?.delivery ?? null;
  const error = selectedId === null ? deliveriesQuery.error : selectedQuery.error;

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Deliveries · {title}</DialogTitle>
          <DialogDescription>Recent requests to this task's webhook URL.</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {error ? (
            <p className="text-sm text-destructive">
              {hidden ? "Could not load deliveries." : error}
            </p>
          ) : null}
          {selectedId !== null && selected === null && selectedQuery.error === null ? (
            <ListState loading size="compact" title="Loading delivery…" />
          ) : selected ? (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <Badge variant={webhookDeliveryTone(selected.outcome)}>
                  {WEBHOOK_DELIVERY_OUTCOME_LABELS[selected.outcome]}
                </Badge>
                <span>
                  {selected.method} · {pastLabel(selected.receivedAt, nowMs)}
                </span>
                {selected.signatureVerified ? (
                  <span className="text-muted-foreground">Signature verified</span>
                ) : null}
              </div>
              {selected.error ? (
                <p className="text-sm text-destructive">
                  {hidden ? "The delivery failed." : selected.error}
                </p>
              ) : null}
              <DeliveryBlock title="Prompt">
                {selected.renderedPrompt ?? "No run was started for this request."}
              </DeliveryBlock>
              {selected.missingFields.length > 0 ? (
                <p className="text-sm text-muted-foreground">
                  Empty placeholders: {selected.missingFields.join(", ")}
                </p>
              ) : null}
              <DeliveryBlock title="Headers">
                {Object.entries(selected.headers)
                  .map(([name, value]) => `${name}: ${value}`)
                  .join("\n")}
              </DeliveryBlock>
              {selected.query ? (
                <DeliveryBlock title="Query">{selected.query}</DeliveryBlock>
              ) : null}
              <DeliveryBlock title={selected.bodyTruncated ? "Body (truncated)" : "Body"}>
                {selected.body || "(empty)"}
              </DeliveryBlock>
            </div>
          ) : selectedId !== null ? null : deliveries === null ? (
            <ListState loading size="compact" title="Loading deliveries…" />
          ) : deliveries.length === 0 ? (
            <ListState
              size="compact"
              title="No requests yet"
              description="Requests sent to this task's webhook URL will appear here."
            />
          ) : (
            <ul className="divide-y divide-border/50">
              {deliveries.map((delivery) => (
                <li key={delivery.id}>
                  <button
                    type="button"
                    className="flex min-h-10 w-full cursor-pointer flex-wrap items-center gap-2 rounded-md px-2 py-2 text-left text-sm transition-colors hover:bg-accent/50"
                    onClick={() => setSelectedId(delivery.id)}
                  >
                    <Badge variant={webhookDeliveryTone(delivery.outcome)}>
                      {WEBHOOK_DELIVERY_OUTCOME_LABELS[delivery.outcome]}
                    </Badge>
                    <span>{delivery.method}</span>
                    <span className="text-muted-foreground">
                      {pastLabel(delivery.receivedAt, nowMs)}
                    </span>
                    {delivery.missingFields.length > 0 ? (
                      <span className="text-muted-foreground">
                        {emptyPlaceholdersLabel(delivery.missingFields)}
                      </span>
                    ) : null}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </DialogPanel>
        <DialogFooter>
          {selectedId !== null ? (
            <Button variant="outline" size="sm" onClick={() => setSelectedId(null)}>
              Back
            </Button>
          ) : (
            <Button
              variant="outline"
              size="sm"
              disabled={deliveriesQuery.isPending}
              onClick={deliveriesQuery.refresh}
            >
              Refresh
            </Button>
          )}
          <DialogClose render={<Button size="sm" />}>Done</DialogClose>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function DeliveryBlock({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="space-y-1">
      <Label>{title}</Label>
      <pre className="max-h-64 overflow-auto rounded-md bg-muted p-2 text-xs whitespace-pre-wrap break-all">
        {children}
      </pre>
    </div>
  );
}

function WebhookEndpointField({
  environmentId,
  task,
  onRotated,
}: {
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask | null;
  readonly onRotated?: (before: ScheduledTask, after: ScheduledTask) => void;
}) {
  const canRotate = useAtomValue(
    serverEnvironment.rotateScheduledTaskWebhookToken.permissionAtom(environmentId),
  );
  const httpBaseUrl = useEnvironmentDisplayBaseUrl(environmentId);
  const { copyToClipboard, isCopied } = useCopyToClipboard({ target: "webhook URL" });
  const rotate = useAtomCommand(serverEnvironment.rotateScheduledTaskWebhookToken, {
    label: "scheduled task rotate webhook token",
  });
  const [rotating, setRotating] = useState(false);
  const hidden = usePrivacyMode();
  const endpoint = task?.webhook;
  if (!task || !endpoint) {
    return <p className="text-sm text-muted-foreground">{missingWebhookUrlText(task)}</p>;
  }
  const { address: url, copyable, note } = webhookAddress(endpoint, httpBaseUrl);
  const rotateUrl = async () => {
    const confirmed =
      (await requestConfirmDialog("Rotate this webhook URL?\nThe current URL stops working.", {
        variant: "destructive",
      })) ??
      // No themed dialog host is mounted; fall back to the native prompt
      // rather than rotating unasked.
      window.confirm("Rotate this webhook URL? The current URL stops working.");
    if (!confirmed) return;
    setRotating(true);
    const result = await rotate({ environmentId, input: { id: task.id } });
    setRotating(false);
    if (result._tag === "Success") onRotated?.(task, result.value.task);
    toastCommandFailure(result, "Could not rotate webhook URL", {
      unconfirmed: "Check the webhook URL before trying again.",
    });
  };
  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-2">
        <Input
          readOnly
          aria-label="Webhook URL"
          onCopy={copyHiddenField(hidden, url)}
          value={hidden ? "Hidden webhook URL" : url}
          onFocus={(event) => event.currentTarget.select()}
        />
        <Button
          size="sm"
          variant="outline"
          type="button"
          // A bare path is not a URL a sender can call.
          disabled={!copyable}
          onClick={() => copyToClipboard(url, undefined)}
        >
          <CopyIcon />
          {isCopied ? "Copied" : "Copy"}
        </Button>
        <Button
          size="sm"
          variant="outline"
          type="button"
          disabled={rotating || !canRotate}
          onClick={() => void rotateUrl()}
        >
          Rotate
        </Button>
      </div>
      {!hidden && note !== null ? <p className="text-xs text-muted-foreground">{note}</p> : null}
      {endpoint.url !== null ? <WebhookDeliveryMode environmentId={environmentId} /> : null}
    </div>
  );
}

/**
 * Whether T3 Connect forwards requests live or holds them while the
 * environment is offline. The setting is per environment and only readable
 * for this machine's own environment, so other environments show nothing.
 */
function WebhookDeliveryMode({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const cloudLink = usePrimaryCloudLinkState();
  if (cloudLink.target?.environmentId !== environmentId || cloudLink.data === null) return null;
  return (
    <p className="text-xs text-muted-foreground">
      {cloudLink.data.holdWebhooksWhileOffline
        ? "Held for up to 24 hours while this computer is offline. "
        : "Forwarded live. Requests fail while this computer is offline. "}
      <Link to="/settings/connections" className="underline underline-offset-2">
        Change in Connections
      </Link>
    </p>
  );
}

function ScheduleDays({
  days,
  onChange,
}: {
  days: ReadonlySet<number> | undefined;
  onChange: (days: ReadonlySet<number>) => void;
}) {
  return (
    <ToggleGroup
      multiple
      aria-label="Days to run"
      value={(days ? [...days] : SCHEDULED_TASK_WEEK.map(({ day }) => day)).map(String)}
      onValueChange={(values) => {
        if (values.length > 0) onChange(new Set(values.map(Number)));
      }}
    >
      {SCHEDULED_TASK_WEEK.map(({ day, short }) => (
        <Toggle key={day} value={String(day)} aria-label={WEEKDAY_LABELS[day]}>
          {short}
        </Toggle>
      ))}
    </ToggleGroup>
  );
}

/** Recurring times follow the selected computer. A one-time message is entered in this device's time. */
function SchedulePreview({ draft, computer }: { draft: DraftState; computer: string }) {
  const format = usePrimarySettings((settings) => settings.timestampFormat);
  if (draft.scheduleMode === "webhook") return "On webhook";
  const schedule = scheduleFromDraft(draft);
  if (schedule === null || schedule.type === "webhook") return "Choose a valid schedule.";
  if (schedule.type === "interval") {
    const problem = scheduledTaskScheduleProblem({ type: "interval", schedule, hasSecret: false });
    if (problem) return problem.message;
  }
  const label = scheduleLabel(schedule, format);
  if (schedule.type === "once") return label + " here";
  if (schedule.type === "interval" && !schedule.weekdays?.length && !schedule.hours) return label;
  return label + " · Local time on " + computer;
}

/** The same editor in a chat window, which has no Settings page of its own. */
export function RepeatedMessageDialog({
  message,
  onClose,
}: {
  message: RepeatedMessage;
  onClose: () => void;
}) {
  return (
    <SettingsScopeProvider search={{ machine: message.environmentId }} onChange={() => {}}>
      <ScheduledTaskEditorDialog
        initialEnvironmentId={message.environmentId}
        task={null}
        duplicate={undefined}
        repeated={repeatedMessageDraft(message)}
        onClose={onClose}
      />
    </SettingsScopeProvider>
  );
}

function ScheduledTaskEditorDialog({
  initialEnvironmentId,
  task,
  duplicate,
  duplicateDeletedChat,
  repeated,
  onClose,
}: {
  readonly initialEnvironmentId: EnvironmentId;
  readonly duplicate: DraftState | undefined;
  readonly duplicateDeletedChat?: boolean | undefined;
  /** A message of a chat that is to go out every day. */
  readonly repeated: DraftState | undefined;
  readonly task: ScheduledTask | null;
  readonly onClose: () => void;
}) {
  const settingsScope = useSettingsScope();
  const { scope } = settingsScope;
  const connectedEnvironments = usePrivateComputers(settingsScope.connectedEnvironments);
  const [environmentId, setEnvironmentId] = useState(initialEnvironmentId);
  const environment = useEnvironment(environmentId);
  const privateLabel = usePrivacyLabel();
  const connected =
    environment?.connection.phase === "connected" && environment.serverConfig !== null;
  const signIn = scheduleSignInHint(
    useConnectionIssue(environment?.connection.phase === "error" ? environmentId : null),
  );
  const tasksQuery = useEnvironmentQuery(
    connected ? serverEnvironment.scheduledTasksLive({ environmentId, input: {} }) : null,
  );
  const allProjects = useProjects();
  const projects = useMemo(
    () =>
      allProjects.filter(
        (project) =>
          project.environmentId === environmentId &&
          matchesScheduledTaskScope(scope, environmentId, project.id),
      ),
    [allProjects, environmentId, scope],
  );
  const projectLabels = settingsProjectLabels(projects, connectedEnvironments, privateLabel);
  const settings = useEnvironmentSettings(environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const canOperate = useAtomValue(
    serverEnvironment.upsertScheduledTask.permissionAtom(environmentId),
  );
  const upsertTask = useAtomCommand(serverEnvironment.upsertScheduledTask, {
    label: "scheduled task upsert",
  });
  const filledIn = duplicate ?? repeated;
  const blankTask = task === null && !filledIn;
  const [draft, setDraft] = useState<DraftState>(() =>
    task ? taskToDraft(task) : (filledIn ?? createNewTaskDraft(projects[0]?.id ?? "")),
  );
  // Only words the user wrote should follow them to a timed task or a reopened draft.
  const [suggestWebhookPrompt, setSuggestWebhookPrompt] = useState(false);
  const prompt =
    suggestWebhookPrompt && draft.scheduleMode === "webhook" && !draft.prompt.trim()
      ? DEFAULT_WEBHOOK_PROMPT
      : draft.prompt;
  const hidden = usePrivacyMode();
  const nameFromPrompt = scheduledTaskNameFromPrompt(prompt);
  const maskTitle = hidden && (task !== null || duplicate !== undefined);
  const [checkoutEntry, setCheckoutEntry] = useState<string | null>(null);
  const maskCheckout =
    hidden && !!draft.existingWorktreePath && checkoutEntry !== draft.existingWorktreePath;
  const title = draft.title.trim() || nameFromPrompt;
  const titleRef = useRef<HTMLInputElement>(null);
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const [enabledChoice, setEnabledChoice] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const submissionPending = useRef(false);
  const editingTaskMissing =
    draft.editingId !== null &&
    tasksQuery.data !== null &&
    !tasksQuery.data.tasks.some((entry) => entry.id === draft.editingId);
  // The live row, so a rotated URL shows up without reopening the dialog.
  // Once the list has loaded, a missing task is gone; don't keep showing its URL.
  const liveTask = tasksQuery.data
    ? (tasksQuery.data.tasks.find((entry) => entry.id === draft.editingId) ?? null)
    : task;
  const [base, setBase] = useState(draft);
  const [baseEditMark, setBaseEditMark] = useState(task?.editMark);
  const incoming = useMemo(
    () => liveTask && taskToDraft(liveTask, base.onceAt),
    [liveTask, base.onceAt],
  );
  const [disputed, setDisputed] = useState<readonly string[]>([]);
  let conflict = false;
  // While this window saves, a change can be its own save on the way back.
  if (!saving && tasksQuery.data && liveTask && incoming) {
    // A rename or pause can arrive with a new signing secret. The edit mark covers both,
    // so check it before merging visible changes that would advance our mark. Without a
    // signature there is no secret to lose, and one switched off here is not saved.
    const signs = draft.scheduleMode === "webhook" && draft.signatureEnabled;
    const editedSignature =
      (base.signatureEnabled || incoming.signatureEnabled) &&
      (signs !== base.signatureEnabled ||
        (signs &&
          (draft.signatureSecret.trim() !== "" ||
            draft.signatureHeader !== base.signatureHeader ||
            draft.signaturePrefix !== base.signaturePrefix ||
            draft.signatureEncoding !== base.signatureEncoding)));
    if (
      editedSignature &&
      baseEditMark !== undefined &&
      liveTask.editMark !== undefined &&
      liveTask.editMark !== baseEditMark
    ) {
      conflict = true;
    } else if (!Equal.equals(incoming, base)) {
      const { draft: merged, conflicts } = mergeTaskDraft(base, draft, incoming, disputed);
      if (!Equal.equals(conflicts, disputed)) setDisputed(conflicts);
      if (merged) {
        setBase(incoming);
        setDraft(merged);
        setBaseEditMark(liveTask.editMark);
      } else {
        conflict = true;
      }
    } else {
      if (disputed.length) setDisputed([]);
      if (liveTask.editMark !== undefined && liveTask.editMark !== baseEditMark)
        setBaseEditMark(liveTask.editMark);
    }
  }
  // Once the switch agrees with the saved task, a later pause or resume elsewhere wins.
  if (enabledChoice === liveTask?.enabled) setEnabledChoice(null);
  const enabled = enabledChoice ?? liveTask?.enabled ?? draft.enabled;
  const supportsCatchUp = environment?.serverConfig?.scheduledTaskCatchUp === true;
  const supportsIntervalLimits = environment?.serverConfig?.scheduledTaskIntervalLimits === true;
  const limitsUnavailable =
    draft.scheduleMode === "interval" &&
    !supportsIntervalLimits &&
    (draft.limitHours || (draft.intervalDays && draft.intervalDays.size < 7));
  // A task that writes to a chat follows its project, even if an older editor saved a different one.
  const targetChat = useThreadShell(
    draft.threadId ? scopeThreadRef(environmentId, draft.threadId as ThreadId) : null,
  );
  const targetChatDeletedInShell = useThreadDeletedInShell(
    draft.threadId && !targetChat
      ? scopeThreadRef(environmentId, draft.threadId as ThreadId)
      : null,
  );
  const targetChatDeleted =
    draft.threadId !== "" &&
    (targetChat?.deletedAt != null ||
      (!targetChat &&
        ((liveTask?.threadId === draft.threadId && failedForDeletedChat(liveTask)) ||
          (duplicate !== undefined &&
            duplicate.threadId === draft.threadId &&
            duplicateDeletedChat === true) ||
          targetChatDeletedInShell)));
  // A chat that already exists keeps its own workspace and model; only a new chat or unprepared
  // draft uses the workspace and model fields saved on the task.
  const sendsToExistingChat = draft.threadId !== "" && !draft.prepareWorkspace;
  const targetChatName =
    targetChat && targetChat.title
      ? privateLabel("Chat", targetChat.id ?? draft.threadId, targetChat.title)
      : null;
  const selectedProjectId = targetChat?.projectId || draft.projectId || projects[0]?.id || "";
  const selectedProject = projects.find((project) => project.id === selectedProjectId);
  const baseRefs = useEnvironmentQuery(
    connected && !sendsToExistingChat && selectedProject?.workspaceRoot
      ? vcsEnvironment.listRefs({
          environmentId,
          input: { cwd: selectedProject.workspaceRoot, query: draft.baseRef, limit: 10 },
        })
      : null,
  );
  // ThreadLaunchService tries master, then the checked out branch in a local
  // repo without main. Git lists exact matches and the current checkout first.
  const localCwd =
    draft.baseRef === "main" &&
    draft.workspaceMode === "worktree" &&
    !baseRefs.error &&
    baseRefs.data?.isRepo &&
    !baseRefs.data.hasPrimaryRemote &&
    !baseRefs.data.refs.some((ref) => ref.name === "main")
      ? selectedProject?.workspaceRoot
      : null;
  const master = useEnvironmentQuery(
    localCwd
      ? vcsEnvironment.listRefs({
          environmentId,
          input: { cwd: localCwd, query: "master", limit: 1 },
        })
      : null,
  );
  const checkout = useEnvironmentQuery(
    localCwd
      ? vcsEnvironment.listRefs({ environmentId, input: { cwd: localCwd, limit: 1 } })
      : null,
  );
  const baseRef =
    localCwd && master.data && !master.error && !checkout.error
      ? master.data.refs[0]?.name === "master"
        ? "master"
        : (checkout.data?.refs.find((ref) => ref.current)?.name ?? draft.baseRef)
      : draft.baseRef;
  // The server runs worktree tasks in place outside Git. Keep the user's choice
  // in the draft in case they switch back to a repository.
  const outsideGit = baseRefs.data?.isRepo === false && !baseRefs.error;
  const workspaceMode =
    outsideGit && draft.workspaceMode === "worktree" ? "root" : draft.workspaceMode;
  const folderLabel = outsideGit
    ? selectedProject?.isScratch
      ? "Use a scratch folder"
      : "Use this folder"
    : SCHEDULED_TASK_WORKSPACE_LABELS.root;
  // The task runs in selectedProject, so its model picker should reflect that
  // project's effective enablement, not just the machine's.
  const instanceEntries = useMemo(
    () =>
      sortProviderInstanceEntries(
        applyProviderInstanceSettings(
          deriveProviderInstanceEntries(providers),
          settings,
          selectedProject?.id ?? null,
        ),
      ),
    [providers, settings, selectedProject?.id],
  );

  // The real model picker is keyed by a `${instanceId}:${model}` string, which
  // is exactly how the draft stores its selection.
  const firstInstance = instanceEntries[0];
  const keyedSelection = splitModelKey(draft.modelKey);
  const draftSelection =
    draft.baseModelSelection &&
    draft.baseModelSelection.instanceId === keyedSelection?.instanceId &&
    draft.baseModelSelection.model === keyedSelection.model
      ? draft.baseModelSelection
      : keyedSelection;
  const modelOptionsByInstance = useMemo(
    () =>
      getCustomModelOptionsByInstance(
        settings,
        providers,
        draftSelection?.instanceId,
        draftSelection?.model,
        {
          keepHiddenSelection: true,
        },
      ),
    [settings, providers, draftSelection?.instanceId, draftSelection?.model],
  );

  const activeSelection = scheduledTaskModelSelection(
    settings,
    selectedProject ?? null,
    instanceEntries,
    modelOptionsByInstance,
    draftSelection ? { selection: draftSelection, accountPinned: draft.accountPinned } : undefined,
  );
  const activeInstanceId =
    activeSelection?.instanceId ?? firstInstance?.instanceId ?? ("" as ProviderInstanceId);
  const activeModel = activeSelection?.model ?? "";
  const accountPinned = draft.accountPinned && draftSelection?.instanceId === activeInstanceId;
  // Auto picks for a chat that starts, so a task that writes to a running one has none.
  const autoOffered =
    autoModelAvailable(environment?.serverConfig) &&
    (draft.threadId === "" || draft.prepareWorkspace);
  const onAuto = autoOffered && draft.autoModel;
  const activeEntry = instanceEntries.find((entry) => entry.instanceId === activeInstanceId);
  const supportedModes = activeEntry?.snapshot.supportedRuntimeModes;
  const approvalModes = findAcpApprovalModes(
    activeEntry?.models.find((model) => model.slug === activeModel)?.capabilities
      ?.optionDescriptors ?? [],
  );
  const offeredPermissionModes = runtimeModeOptions.filter(
    (mode) =>
      (!supportedModes?.length || supportedModes.includes(mode)) &&
      (!approvalModes || approvalModes.approvals[mode] !== undefined),
  );
  const permissionModes =
    offeredPermissionModes.length > 0 ? offeredPermissionModes : runtimeModeOptions;
  const effectiveRuntimeMode = permissionModes.includes(draft.runtimeMode)
    ? draft.runtimeMode
    : (permissionModes[0] ?? draft.runtimeMode);
  const PermissionIcon = runtimeModeConfig[effectiveRuntimeMode].icon;
  const failureNotice = useRef<string | null>(null);
  const clearFailure = () => {
    if (failureNotice.current !== null) toastManager.close(failureNotice.current);
    failureNotice.current = null;
  };
  // What it asked for may be there now, and it can stand over the form's own controls.
  useEffect(
    () => () => {
      if (failureNotice.current !== null) toastManager.close(failureNotice.current);
      failureNotice.current = null;
    },
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Any change to the form ends the notice.
    [draft],
  );
  const reportFailure = (title: string, error: unknown) => {
    failureNotice.current = toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description: error instanceof Error ? error.message : String(error),
        ...(error instanceof Error
          ? { data: { whenNamesHidden: { description: "Could not save this task." } } }
          : {}),
      }),
    );
  };

  const submit = async () => {
    clearFailure();
    if (draft.scheduleMode === "once") {
      const unavailable = scheduledMessageUnavailableReason(environment?.serverConfig);
      if (unavailable) {
        reportFailure("Update required", unavailable);
        return;
      }
    }
    if (
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) ||
      submissionPending.current ||
      saving ||
      conflict ||
      editingTaskMissing ||
      !connected ||
      tasksQuery.data === null
    )
      return;
    const modelSelection =
      activeSelection ?? (sendsToExistingChat ? draft.baseModelSelection : null);
    if (draft.scheduleMode === "fixed" && draft.runMissed && !supportsCatchUp) {
      reportFailure("Update required", "Update SSHCode on this computer or turn off the late run.");
      return;
    }
    const schedule = scheduleFromDraft(draft);
    if (limitsUnavailable) {
      reportFailure("Update required", INTERVAL_LIMITS_UPDATE);
      return;
    }
    if (draft.scheduleMode === "interval" && schedule === null) {
      reportFailure("Invalid hours", INVALID_INTERVAL_HOURS);
      return;
    }
    const problem = scheduledTaskFormProblem({
      name: title,
      prompt,
      project: projects.some((project) => project.id === selectedProjectId),
      model: modelSelection !== null,
      type: draft.scheduleMode === "fixed" ? "fixed_time" : draft.scheduleMode,
      schedule,
      hasSecret: scheduledTaskHasWebhookSecret(liveTask),
      workspace: sendsToExistingChat ? "root" : workspaceMode,
      checkoutPath: sendsToExistingChat ? "" : draft.existingWorktreePath,
    });
    if (problem !== null) {
      reportFailure(problem.title, problem.message);
      if (!prompt.trim()) promptRef.current?.focus();
      return;
    }
    if (schedule === null || modelSelection === null) return;
    // Outside Git the picker shows where the task runs today. Keep the saved branch
    // and origin choice for the next time this folder is a repository.
    const savedWorkspace = liveTask?.workspaceStrategy;
    const workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy =
      savedWorkspace?.type === "worktree" &&
      draft.workspaceMode === "worktree" &&
      draft.baseRef === savedWorkspace.baseRef &&
      draft.startFromOrigin === (savedWorkspace.startFromOrigin ?? false)
        ? savedWorkspace
        : workspaceMode === "root"
          ? { type: "root" }
          : workspaceMode === "existing_worktree"
            ? { type: "existing_worktree", worktreePath: draft.existingWorktreePath.trim() }
            : {
                type: "worktree",
                baseRef: baseRef.trim() || "main",
                startFromOrigin: draft.startFromOrigin,
              };
    const input: ScheduledTaskUpsertInput = {
      ...(draft.editingId
        ? {
            id: draft.editingId as ScheduledTaskId,
            requireExisting: true,
            expectedEditMark: baseEditMark ?? liveTask?.editMark,
          }
        : {}),
      title,
      prompt: prompt.trim(),
      enabled,
      schedule: omitUnsupportedScheduleClears(schedule, environment?.serverConfig),
      projectId: selectedProjectId as ProjectId,
      threadId: draft.threadId ? (draft.threadId as ThreadId) : null,
      workspaceStrategy,
      modelSelection,
      accountPinned,
      autoModel: onAuto,
      runtimeMode: sendsToExistingChat ? draft.runtimeMode : effectiveRuntimeMode,
      interactionMode: draft.interactionMode,
      creationSource: "web",
    };
    // Lock before React renders, and keep successful creates locked until the form closes.
    submissionPending.current = true;
    setSaving(true);
    // An edit saves the same task however often it arrives; each new one would be another task.
    const result = await (draft.editingId
      ? upsertTask({ environmentId, input })
      : sendOnce(["new scheduled task", environmentId, input], (id) =>
          upsertTask({ environmentId, input: { ...input, commandId: CommandId.make(id) } }),
        ));
    setSaving(false);
    if (result._tag === "Failure") {
      submissionPending.current = false;
      if (isUnconfirmed(result)) {
        reportFailure("Could not confirm the save", "Check Scheduled tasks before trying again.");
      } else reportFailure("Could not save scheduled task", squashAtomCommandFailure(result));
      return;
    }
    if (blankTask) keepUnfinishedTask(null);
    onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={async (open) => {
        if (open || submissionPending.current) return;
        if (
          !blankTask &&
          (conflict ||
            !Equal.equals(comparableTaskDraft(base), comparableTaskDraft({ ...draft, enabled })))
        ) {
          const message = "Discard changes to this scheduled task?";
          const discard =
            (await requestConfirmDialog(message, { variant: "destructive" })) ??
            window.confirm(message);
          if (!discard) return;
        }
        if (blankTask) keepUnfinishedTask(draft);
        clearFailure();
        onClose();
      }}
    >
      <DialogPopup
        className="max-w-xl"
        initialFocus={task === null && !maskTitle ? titleRef : true}
      >
        <DialogHeader>
          <DialogTitle>
            {draft.editingId ? "Edit task" : duplicate ? "Duplicate task" : "New task"}
          </DialogTitle>
          <DialogDescription>
            <span className="line-clamp-2">
              {enabled ? null : "Paused · "}
              <SchedulePreview
                draft={draft}
                computer={
                  environment
                    ? privateLabel("Computer", environmentId, environment.label)
                    : "the selected computer"
                }
              />
            </span>
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          <fieldset disabled={saving} className="min-w-0 space-y-3">
            {!connected ? (
              <p className="text-sm text-destructive">{signIn ?? SCHEDULED_TASK_AWAY}</p>
            ) : null}
            {tasksQuery.error ? (
              <p className="text-sm text-destructive" role="status">
                {hidden ? "Could not load scheduled tasks." : tasksQuery.error}
              </p>
            ) : null}
            {editingTaskMissing ? (
              <p className="text-xs text-destructive" role="status">
                {SCHEDULED_TASK_GONE}
              </p>
            ) : null}
            <div className="space-y-3">
              <Field label="Name" htmlFor="scheduled-task-title">
                <Input
                  ref={titleRef}
                  id="scheduled-task-title"
                  placeholder={(!hidden && nameFromPrompt) || "e.g. Check for Sentry issues"}
                  disabled={maskTitle}
                  value={
                    maskTitle
                      ? privateLabel("Task", draft.editingId ?? draft.title, draft.title)
                      : draft.title
                  }
                  onChange={(event) =>
                    setDraft((current) => ({ ...current, title: event.target.value }))
                  }
                />
              </Field>

              <Field label="Prompt" htmlFor="scheduled-task-prompt">
                <Textarea
                  ref={promptRef}
                  id="scheduled-task-prompt"
                  className="max-h-64 overflow-y-auto"
                  placeholder="What should the agent do each time this runs?"
                  value={prompt}
                  onChange={(event) => {
                    setSuggestWebhookPrompt(false);
                    setDraft((current) => ({ ...current, prompt: event.target.value }));
                  }}
                />
              </Field>
            </div>
            <div className="grid min-w-0 gap-3 border-t border-border/60 pt-3 sm:grid-cols-2">
              <Field label="Runs on" htmlFor="scheduled-task-environment">
                <Select
                  value={environmentId}
                  disabled={task !== null || draft.threadId !== "" || saving}
                  onValueChange={(id) => {
                    const next = connectedEnvironments.find((entry) => entry.environmentId === id);
                    if (!next) return;
                    setEnvironmentId(next.environmentId);
                    setDraft((current) => ({
                      ...current,
                      projectId: "",
                      modelKey: "",
                      accountPinned: false,
                      baseModelSelection: null,
                      baseRef: "main",
                      startFromOrigin: true,
                      existingWorktreePath: "",
                    }));
                  }}
                >
                  <SelectTrigger id="scheduled-task-environment" size="sm">
                    <SelectValue>
                      <span className="flex items-center gap-2">
                        <EnvironmentMachineIcon
                          kind={resolveEnvironmentMachineKind(environment?.serverConfig ?? null)}
                          className="size-4"
                        />
                        {environment
                          ? privateLabel("Computer", environment.environmentId, environment.label)
                          : "Unavailable computer"}
                      </span>
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {connectedEnvironments.map((entry) => (
                      <SelectItem key={entry.environmentId} value={entry.environmentId}>
                        <EnvironmentMachineIcon
                          kind={resolveEnvironmentMachineKind(entry.serverConfig)}
                          className="size-4"
                        />
                        {entry.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </Field>
              <Field label="Project" htmlFor="scheduled-task-project">
                <Select
                  value={selectedProjectId}
                  disabled={draft.threadId !== ""}
                  onValueChange={(projectId) =>
                    setDraft((current) => ({ ...current, projectId: projectId ?? "" }))
                  }
                >
                  <SelectTrigger size="sm" id="scheduled-task-project">
                    <SelectValue placeholder="Select a project">
                      {selectedProject && projectLabels.get(selectedProject)}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {projects.map((project) => (
                      <SelectItem key={project.id} value={project.id}>
                        {projectLabels.get(project)}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                {duplicate && !sendsToExistingChat && draft.threadId ? (
                  <p className="text-xs text-muted-foreground">
                    {targetChatName
                      ? `Sends to ${targetChatName}.`
                      : "Sends to an existing draft chat."}
                  </p>
                ) : null}
                {sendsToExistingChat ? (
                  <p className="text-xs text-muted-foreground">
                    {targetChatDeleted
                      ? "This chat was deleted."
                      : targetChatName
                        ? `Sends to ${targetChatName}${targetChat?.archivedAt != null ? " (archived)" : ""}. Keeps that chat's workspace and model.`
                        : "Chat unavailable."}
                  </p>
                ) : null}
              </Field>

              {sendsToExistingChat ? null : (
                <Field label="Workspace" htmlFor="scheduled-task-workspace">
                  <Select
                    value={workspaceMode}
                    onValueChange={(value) =>
                      setDraft((current) => ({ ...current, workspaceMode: value as WorkspaceMode }))
                    }
                  >
                    <SelectTrigger size="sm" id="scheduled-task-workspace">
                      <SelectValue>
                        {workspaceMode === "root"
                          ? folderLabel
                          : SCHEDULED_TASK_WORKSPACE_LABELS[workspaceMode]}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {!outsideGit ? (
                        <SelectItem value="worktree">
                          {SCHEDULED_TASK_WORKSPACE_LABELS.worktree}
                        </SelectItem>
                      ) : null}
                      <SelectItem value="root">{folderLabel}</SelectItem>
                      <SelectItem value="existing_worktree">
                        {SCHEDULED_TASK_WORKSPACE_LABELS.existing_worktree}
                      </SelectItem>
                    </SelectPopup>
                  </Select>
                </Field>
              )}
              {!sendsToExistingChat && workspaceMode === "worktree" ? (
                <Field label="Base branch" htmlFor="scheduled-task-base-ref">
                  <WorktreeBaseBranchPicker
                    key={`${environmentId}:${selectedProjectId}`}
                    id="scheduled-task-base-ref"
                    environmentId={environmentId}
                    cwd={selectedProject?.workspaceRoot ?? null}
                    baseRefs={baseRefs.data}
                    value={baseRef}
                    onValueChange={(baseRef) => setDraft((current) => ({ ...current, baseRef }))}
                    startFromOrigin={draft.startFromOrigin}
                    onStartFromOriginChange={(startFromOrigin) =>
                      setDraft((current) => ({ ...current, startFromOrigin }))
                    }
                    disabled={saving || !connected}
                  />
                </Field>
              ) : null}
              {!sendsToExistingChat && workspaceMode === "existing_worktree" ? (
                <Field label="Checkout path" htmlFor="scheduled-task-checkout">
                  <Input
                    id="scheduled-task-checkout"
                    readOnly={maskCheckout}
                    onCopy={copyHiddenField(maskCheckout, draft.existingWorktreePath)}
                    value={
                      maskCheckout
                        ? privateLabel(
                            "Folder",
                            draft.existingWorktreePath,
                            draft.existingWorktreePath,
                          )
                        : draft.existingWorktreePath
                    }
                    placeholder="/path/to/checkout"
                    onBlur={() => setCheckoutEntry(null)}
                    onChange={(event) => {
                      const existingWorktreePath = event.target.value;
                      if (hidden) setCheckoutEntry(existingWorktreePath);
                      setDraft((current) => ({ ...current, existingWorktreePath }));
                    }}
                  />
                </Field>
              ) : null}

              {sendsToExistingChat ? null : (
                <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 sm:col-span-2">
                  <Label>Model</Label>
                  <div className="me-auto min-w-0 max-w-full">
                    <ProviderModelPicker
                      environmentId={environmentId}
                      disabled={saving || !connected}
                      activeInstanceId={activeInstanceId}
                      model={activeModel}
                      activeModelOptions={activeSelection?.options}
                      lockedProvider={null}
                      instanceEntries={instanceEntries}
                      modelOptionsByInstance={modelOptionsByInstance}
                      isComposerOwned={false}
                      accountSession="new"
                      balanceAccounts={settings.balanceAccounts}
                      accountPinned={accountPinned}
                      triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                      {...(autoOffered
                        ? {
                            autoSelected: onAuto,
                            onSelectAuto: () =>
                              setDraft((current) => ({ ...current, autoModel: true })),
                          }
                        : {})}
                      onInstanceModelChange={(instanceId, model, _options, accountPick) =>
                        setDraft((current) => ({
                          ...current,
                          autoModel: false,
                          modelKey: `${instanceId}:${model}`,
                          accountPinned: accountPinAfterPick({
                            pinned: accountPinned,
                            previousInstanceId: activeInstanceId,
                            nextInstanceId: instanceId,
                            accountPick: accountPick === true,
                          }),
                        }))
                      }
                    />
                  </div>
                  <div className="flex items-center gap-3">
                    <Label htmlFor="scheduled-task-permissions">Permissions</Label>
                    <Select
                      value={effectiveRuntimeMode}
                      disabled={saving || !connected}
                      onValueChange={(runtimeMode) => {
                        if (runtimeMode) setDraft((current) => ({ ...current, runtimeMode }));
                      }}
                    >
                      <SelectTrigger size="sm" id="scheduled-task-permissions" className="w-auto">
                        <PermissionIcon className="size-3.5 shrink-0 text-muted-foreground" />
                        <SelectValue>{runtimeModeConfig[effectiveRuntimeMode].label}</SelectValue>
                      </SelectTrigger>
                      <SelectPopup align="end" alignItemWithTrigger={false}>
                        {permissionModes.map((mode) => {
                          const { icon: Icon, label, description } = runtimeModeConfig[mode];
                          return (
                            <SelectItem key={mode} value={mode} className="min-w-64">
                              <div className="grid gap-0.5">
                                <span className="inline-flex items-center gap-1.5 font-medium">
                                  <Icon className="size-3.5 shrink-0 text-muted-foreground" />
                                  {label}
                                </span>
                                <span className="text-xs leading-4 text-muted-foreground">
                                  {description}
                                </span>
                              </div>
                            </SelectItem>
                          );
                        })}
                      </SelectPopup>
                    </Select>
                  </div>
                </div>
              )}
            </div>
            <div className="space-y-3 border-t border-border/60 pt-3">
              {task?.schedule.type === "interval" &&
              task.schedule.everyMs < MIN_SCHEDULED_TASK_INTERVAL_MS ? (
                <p className="text-sm text-muted-foreground" role="status">
                  This task uses a legacy interval below one minute. Saving updates it to at least
                  one minute.
                </p>
              ) : null}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Label>Schedule</Label>
                <ToggleGroup
                  aria-label="Schedule type"
                  className="max-w-full flex-wrap"
                  value={[draft.scheduleMode]}
                  onValueChange={(values) => {
                    const mode = values[0] as ScheduleMode | undefined;
                    if (
                      mode === "fixed" ||
                      mode === "interval" ||
                      mode === "webhook" ||
                      mode === "once"
                    ) {
                      setSuggestWebhookPrompt(mode === "webhook");
                      setDraft((current) => ({ ...current, scheduleMode: mode }));
                    }
                  }}
                >
                  <Toggle
                    value="once"
                    disabled={environment?.serverConfig?.scheduledMessages !== true}
                    title={
                      signIn ??
                      scheduledMessageUnavailableReason(environment?.serverConfig) ??
                      undefined
                    }
                  >
                    Once
                  </Toggle>
                  <Toggle value="fixed">At a time</Toggle>
                  <Toggle value="interval">Every interval</Toggle>
                  <Toggle value="webhook">On webhook</Toggle>
                </ToggleGroup>
              </div>

              {connected &&
              draft.scheduleMode === "once" &&
              environment?.serverConfig?.scheduledMessages !== true ? (
                <p role="alert" className="text-sm text-muted-foreground">
                  Update SSHCode on this computer to edit scheduled messages.
                </p>
              ) : null}
              {draft.scheduleMode === "once" ? (
                <div className="space-y-2">
                  <Label htmlFor="scheduled-task-once">Send on</Label>
                  <Input
                    id="scheduled-task-once"
                    type="datetime-local"
                    nativeInput
                    value={draft.onceAt}
                    onChange={(event) =>
                      setDraft((current) => ({ ...current, onceAt: event.target.value }))
                    }
                  />
                  <p className="text-xs text-muted-foreground">
                    Time zone:{" "}
                    {Intl.DateTimeFormat().resolvedOptions().timeZone.replaceAll("_", " ")}. If the
                    computer is offline, the message waits until it is back.
                  </p>
                </div>
              ) : draft.scheduleMode === "webhook" ? (
                <div className="space-y-4">
                  <WebhookEndpointField
                    environmentId={environmentId}
                    task={liveTask}
                    // A new URL is no answer to a change from elsewhere that still waits for one.
                    onRotated={(before, after) =>
                      setBaseEditMark((mark) => (mark === before.editMark ? after.editMark : mark))
                    }
                  />
                  <p className="text-xs text-muted-foreground">
                    {
                      "Each request runs the prompt. Use {{body.path}}, {{headers.name}}, {{query.name}}, {{body}} or {{request}} in the prompt; only what it names reaches the agent."
                    }
                  </p>
                  <Field
                    label="Skip requests older than"
                    hint="minutes, optional"
                    htmlFor="scheduled-task-max-age"
                  >
                    <Input
                      id="scheduled-task-max-age"
                      type="number"
                      nativeInput
                      min={1}
                      max={MAX_WEBHOOK_DELIVERY_AGE_MINUTES}
                      placeholder="Run every request"
                      value={draft.maxDeliveryAgeMinutes}
                      onChange={(event) =>
                        setDraft((current) => ({
                          ...current,
                          maxDeliveryAgeMinutes: event.target.value,
                        }))
                      }
                    />
                  </Field>
                  <div className="flex items-center justify-between gap-4">
                    <div className="min-w-0 space-y-1">
                      <Label htmlFor="scheduled-task-signature">Require signature</Label>
                      <p className="text-sm text-muted-foreground">
                        Reject requests without a valid HMAC-SHA256 signature of the body.
                      </p>
                    </div>
                    <Switch
                      id="scheduled-task-signature"
                      checked={draft.signatureEnabled}
                      onCheckedChange={(signatureEnabled) =>
                        setDraft((current) => ({ ...current, signatureEnabled }))
                      }
                    />
                  </div>
                  {draft.signatureEnabled ? (
                    <div className="grid gap-3 sm:grid-cols-2">
                      <Field label="Header" htmlFor="scheduled-task-signature-header">
                        <Input
                          id="scheduled-task-signature-header"
                          value={draft.signatureHeader}
                          onChange={(event) =>
                            setDraft((current) => ({
                              ...current,
                              signatureHeader: event.target.value,
                            }))
                          }
                        />
                      </Field>
                      <Field label="Prefix" htmlFor="scheduled-task-signature-prefix">
                        <Input
                          id="scheduled-task-signature-prefix"
                          value={draft.signaturePrefix}
                          placeholder="None"
                          onChange={(event) =>
                            setDraft((current) => ({
                              ...current,
                              signaturePrefix: event.target.value,
                            }))
                          }
                        />
                      </Field>
                      <Field label="Encoding" htmlFor="scheduled-task-signature-encoding">
                        <Select
                          value={draft.signatureEncoding}
                          onValueChange={(value) =>
                            setDraft((current) => ({
                              ...current,
                              signatureEncoding: value === "base64" ? "base64" : "hex",
                            }))
                          }
                        >
                          <SelectTrigger size="sm" id="scheduled-task-signature-encoding">
                            <SelectValue>{draft.signatureEncoding}</SelectValue>
                          </SelectTrigger>
                          <SelectPopup>
                            <SelectItem value="hex">hex</SelectItem>
                            <SelectItem value="base64">base64</SelectItem>
                          </SelectPopup>
                        </Select>
                      </Field>
                      <Field label="Secret" htmlFor="scheduled-task-signature-secret">
                        <Input
                          id="scheduled-task-signature-secret"
                          type="password"
                          autoComplete="off"
                          value={draft.signatureSecret}
                          placeholder={
                            scheduledTaskHasWebhookSecret(liveTask) ? "Unchanged" : "Shared secret"
                          }
                          onChange={(event) =>
                            setDraft((current) => ({
                              ...current,
                              signatureSecret: event.target.value,
                            }))
                          }
                        />
                      </Field>
                    </div>
                  ) : null}
                </div>
              ) : draft.scheduleMode === "fixed" ? (
                <div className="flex flex-wrap items-center gap-3">
                  <div className="flex items-center gap-2">
                    <Label htmlFor="scheduled-task-time">Run at</Label>
                    <Input
                      type="time"
                      id="scheduled-task-time"
                      nativeInput
                      className="w-32"
                      value={draft.timeOfDay}
                      onChange={(event) =>
                        setDraft((current) => ({ ...current, timeOfDay: event.target.value }))
                      }
                    />
                    <span className="text-xs text-muted-foreground">on</span>
                  </div>
                  <ScheduleDays
                    days={draft.weekdays}
                    onChange={(weekdays) => setDraft((current) => ({ ...current, weekdays }))}
                  />
                </div>
              ) : (
                <>
                  <div className="flex flex-wrap items-center gap-3">
                    <div className="flex items-center gap-2">
                      <Label htmlFor="scheduled-task-interval">Run every</Label>
                      <Input
                        type="number"
                        id="scheduled-task-interval"
                        nativeInput
                        min={1}
                        step="any"
                        className="w-20"
                        value={draft.intervalMinutes}
                        onChange={(event) =>
                          setDraft((current) => ({
                            ...current,
                            intervalMinutes: event.target.value,
                          }))
                        }
                      />
                      <span className="text-xs text-muted-foreground">minutes</span>
                    </div>
                    {supportsIntervalLimits || limitsUnavailable ? (
                      <ScheduleDays
                        days={draft.intervalDays}
                        onChange={(intervalDays) =>
                          setDraft((current) => ({ ...current, intervalDays }))
                        }
                      />
                    ) : null}
                  </div>
                  {supportsIntervalLimits || limitsUnavailable ? (
                    <div className="@container flex flex-wrap items-center justify-between gap-3">
                      <Label htmlFor="scheduled-task-limit-hours">
                        {SCHEDULED_TASK_LIMIT_HOURS}
                      </Label>
                      {draft.limitHours ? (
                        <div className="order-last grid w-full grid-cols-2 gap-2 @lg:order-none @lg:flex @lg:w-auto">
                          {SCHEDULED_TASK_HOUR_FIELDS.map(([key, label]) => (
                            <div
                              key={key}
                              className="flex flex-col gap-1 @lg:flex-row @lg:items-center @lg:gap-2"
                            >
                              <Label htmlFor={`scheduled-task-${key}`}>{label}</Label>
                              <Input
                                type="time"
                                nativeInput
                                id={`scheduled-task-${key}`}
                                className="w-32"
                                value={draft[key]}
                                onChange={({ target: { value } }) =>
                                  setDraft((current) => ({ ...current, [key]: value }))
                                }
                              />
                            </div>
                          ))}
                        </div>
                      ) : null}
                      <Switch
                        id="scheduled-task-limit-hours"
                        checked={draft.limitHours === true}
                        onCheckedChange={(limitHours) =>
                          setDraft((current) => ({ ...current, limitHours }))
                        }
                      />
                    </div>
                  ) : null}
                  {draft.limitHours &&
                  draft.intervalEnd &&
                  draft.intervalEnd < draft.intervalStart ? (
                    <p className="text-xs text-muted-foreground">{SCHEDULED_TASK_OVERNIGHT}</p>
                  ) : null}
                </>
              )}
              {draft.scheduleMode === "fixed" && (supportsCatchUp || draft.runMissed) ? (
                <div className="flex items-center justify-between gap-4">
                  <div className="min-w-0 space-y-1">
                    <Label htmlFor="scheduled-task-run-missed">{SCHEDULED_TASK_RUN_MISSED}</Label>
                    <p
                      id="scheduled-task-run-missed-description"
                      className="text-xs text-muted-foreground"
                    >
                      {supportsCatchUp
                        ? "If it was off or asleep at the set time."
                        : "Update SSHCode on this computer to run missed tasks."}
                    </p>
                  </div>
                  <Switch
                    id="scheduled-task-run-missed"
                    aria-describedby="scheduled-task-run-missed-description"
                    checked={draft.runMissed === true}
                    onCheckedChange={(runMissed) =>
                      setDraft((current) => ({ ...current, runMissed }))
                    }
                  />
                </div>
              ) : null}
            </div>
          </fieldset>
        </DialogPanel>

        <DialogFooter>
          <div className="flex items-center gap-2 sm:mr-auto">
            <div className="min-w-0">
              <Label htmlFor="scheduled-task-enabled">Enabled</Label>
              <p id="scheduled-task-enabled-description" className="sr-only">
                Disabled tasks stay saved but do not run.
              </p>
            </div>
            <Switch
              id="scheduled-task-enabled"
              aria-describedby="scheduled-task-enabled-description"
              disabled={saving}
              checked={enabled}
              onCheckedChange={setEnabledChoice}
            />
          </div>
          {conflict ? (
            <p role="alert" className="text-xs text-destructive">
              This task changed elsewhere. Copy your edits, then reopen the task.
            </p>
          ) : null}
          <Button
            variant="outline"
            size="sm"
            disabled={saving}
            onClick={() => {
              if (blankTask) keepUnfinishedTask(null);
              clearFailure();
              onClose();
            }}
          >
            Cancel
          </Button>
          <Button
            size="sm"
            disabled={
              !canOperate ||
              saving ||
              conflict ||
              editingTaskMissing ||
              !connected ||
              !tasksQuery.data
            }
            onClick={() => void submit()}
          >
            {draft.editingId ? "Save task" : "Create task"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
