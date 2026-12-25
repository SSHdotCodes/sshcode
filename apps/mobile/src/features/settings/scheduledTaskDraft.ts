import {
  scheduledMessageInstant,
  scheduledMessageLocalDateTime,
  scheduledMessageUnavailableReason,
} from "@t3tools/client-runtime/scheduled-message";
import type {
  ModelSelection,
  ServerConfig,
  ProjectId,
  ProviderInteractionMode,
  RuntimeMode,
  ScheduledTask,
  ScheduledTaskUpsertInput,
  ScheduledTaskUpsertSchedule,
  ScheduledTaskWebhookSignature,
  ThreadId,
} from "@t3tools/contracts";

import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import { scheduledTaskFormProblem } from "@t3tools/client-runtime/scheduled-task-form";
import { parseMaxDeliveryAge } from "@t3tools/client-runtime/scheduled-task-webhook";
import {
  resolveProjectSettings,
  type LegacyProjectSettingsFields,
} from "@t3tools/shared/projectSettings";
import {
  buildModelOptions,
  resolveDefaultableModelSelection,
  resolveNewTaskModelSelection,
} from "../../lib/modelOptions";

export function scheduledTaskDefaultModel(
  config: ServerConfig | null,
  project: (LegacyProjectSettingsFields & { readonly id: ProjectId }) | null,
): ModelSelection | null {
  const settings = config?.settings ?? DEFAULT_SERVER_SETTINGS;
  const configured = resolveProjectSettings(settings, project?.id ?? null, project).settings
    .defaultModelSelection;
  const projectDefaultSelection =
    resolveDefaultableModelSelection(config, configured, project?.id ?? null) ??
    resolveDefaultableModelSelection(config, settings.defaultModelSelection, project?.id ?? null);
  return resolveNewTaskModelSelection({
    draftSelection: null,
    projectDefaultSelection,
    stickySelection: null,
    modelOptions: buildModelOptions(
      config,
      projectDefaultSelection,
      undefined,
      project?.id ?? null,
    ),
  });
}

export type ScheduleDraft = {
  readonly mode: "fixed_time" | "interval" | "webhook" | "once";
  readonly timeOfDay: string;
  readonly onceAt: string;
  readonly prepareWorkspace: boolean;
  readonly weekdays: ReadonlyArray<number>;
  readonly intervalMinutes: string;
  /** A webhook signature check configured elsewhere; mobile keeps it but does not edit it. */
  readonly signature: ScheduledTaskWebhookSignature | null;
  /** Minutes as typed; empty runs every held request regardless of age. */
  readonly maxDeliveryAgeMinutes: string;
};

export const DEFAULT_SCHEDULE: ScheduleDraft = {
  mode: "fixed_time",
  timeOfDay: "09:00",
  onceAt: scheduledMessageLocalDateTime(Date.now() + 3_600_000),
  prepareWorkspace: false,
  weekdays: [1, 2, 3, 4, 5],
  intervalMinutes: "15",
  signature: null,
  maxDeliveryAgeMinutes: "",
};

function defaultSchedule(now = Date.now()): ScheduleDraft {
  return {
    ...DEFAULT_SCHEDULE,
    onceAt: scheduledMessageLocalDateTime(now + 3_600_000),
  };
}

export function scheduleDraftForTask(task: Pick<ScheduledTask, "schedule">): ScheduleDraft {
  const base = defaultSchedule();
  switch (task.schedule.type) {
    case "once":
      return {
        ...base,
        mode: "once",
        onceAt: scheduledMessageLocalDateTime(task.schedule.runAt),
        prepareWorkspace: task.schedule.prepareWorkspace === true,
      };
    case "fixed_time":
      return {
        ...base,
        timeOfDay: task.schedule.timeOfDay,
        weekdays: task.schedule.weekdays?.length
          ? [...new Set(task.schedule.weekdays)].sort((a, b) => a - b)
          : [0, 1, 2, 3, 4, 5, 6],
      };
    case "interval":
      return {
        ...base,
        mode: "interval",
        intervalMinutes: String(Math.max(1, task.schedule.everyMs / 60_000)),
      };
    case "webhook":
      return {
        ...base,
        mode: "webhook",
        signature: task.schedule.signature,
        maxDeliveryAgeMinutes:
          task.schedule.maxDeliveryAgeMinutes == null
            ? ""
            : String(task.schedule.maxDeliveryAgeMinutes),
      };
  }
}

export function scheduleFromDraft(draft: ScheduleDraft): ScheduledTaskUpsertSchedule | null {
  if (draft.mode === "once") {
    const runAt = scheduledMessageInstant(draft.onceAt, 0);
    return runAt === null
      ? null
      : { type: "once", runAt, ...(draft.prepareWorkspace ? { prepareWorkspace: true } : {}) };
  }
  if (draft.mode === "webhook") {
    const maxDeliveryAgeMinutes = parseMaxDeliveryAge(draft.maxDeliveryAgeMinutes);
    if (maxDeliveryAgeMinutes === undefined) return null;
    // No secret is sent, so the server keeps the stored one.
    return {
      type: "webhook",
      signature:
        draft.signature === null
          ? null
          : {
              header: draft.signature.header,
              encoding: draft.signature.encoding,
              prefix: draft.signature.prefix,
            },
      maxDeliveryAgeMinutes,
    };
  }
  if (draft.mode === "interval") {
    const minutes = Number(draft.intervalMinutes);
    // Undo floating-point noise from displaying existing millisecond intervals as minutes.
    const everyMs = Math.round(minutes * 60_000);
    return minutes >= 1 && Number.isSafeInteger(everyMs) ? { type: "interval", everyMs } : null;
  }
  const weekdays = [...new Set(draft.weekdays)].sort((a, b) => a - b);
  if (
    !/^([01]?\d|2[0-3]):[0-5]\d$/.test(draft.timeOfDay) ||
    weekdays.length === 0 ||
    weekdays.some((day) => !Number.isInteger(day) || day < 0 || day > 6)
  ) {
    return null;
  }
  return {
    type: "fixed_time",
    timeOfDay: draft.timeOfDay,
    ...(weekdays.length === 7 ? {} : { weekdays }),
  };
}

type Workspace = "worktree" | "root" | "existing_worktree";
export type ScheduledTaskDraft = {
  readonly task: ScheduledTask | null;
  /** The chat it writes in, or null to start a new one each time. */
  readonly threadId: ThreadId | null;
  readonly title: string;
  readonly prompt: string;
  readonly projectId: ProjectId | null;
  readonly modelSelection: ModelSelection | null;
  readonly modelSelectionIsExplicit: boolean;
  /** Whether the account was picked by name. Absent where the form can't: the task's own stays. */
  readonly accountPinned?: boolean;
  /** Absent where Auto can't be picked. The computer then keeps it until the model changes. */
  readonly autoModel?: boolean;
  readonly schedule: ScheduleDraft;
  readonly workspace: Workspace;
  readonly baseRef: string;
  readonly checkoutPath: string;
  readonly enabled: boolean;
  /** The switch was used in this form. */
  readonly enabledChosen?: boolean;
  readonly startFromOrigin: boolean;
  readonly runtimeMode: RuntimeMode;
};

function draftSignature(draft: ScheduledTaskDraft): string {
  return JSON.stringify([
    draft.threadId,
    draft.autoModel ?? null,
    draft.accountPinned ?? null,
    draft.title,
    draft.prompt,
    draft.projectId,
    draft.modelSelection?.instanceId,
    draft.modelSelection?.model,
    [...(draft.modelSelection?.options ?? [])]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((option) => [option.id, option.value]),
    draft.schedule.mode,
    draft.schedule.timeOfDay,
    draft.schedule.onceAt,
    draft.schedule.prepareWorkspace,
    [...draft.schedule.weekdays].sort((a, b) => a - b),
    draft.schedule.intervalMinutes,
    draft.schedule.maxDeliveryAgeMinutes,
    draft.workspace,
    draft.baseRef,
    draft.checkoutPath,
    draft.enabled,
    draft.startFromOrigin,
    draft.runtimeMode,
  ]);
}

export function hasScheduledTaskDraftChanges(
  initial: ScheduledTaskDraft,
  current: ScheduledTaskDraft,
): boolean {
  return draftSignature(initial) !== draftSignature(current);
}

export function createDraft(
  projectId: ProjectId | null,
  modelSelection: ModelSelection | null,
): ScheduledTaskDraft {
  return {
    task: null,
    threadId: null,
    title: "",
    prompt: "",
    projectId,
    modelSelection,
    modelSelectionIsExplicit: false,
    schedule: defaultSchedule(),
    workspace: "worktree",
    baseRef: "main",
    checkoutPath: "",
    enabled: true,
    startFromOrigin: true,
    runtimeMode: "full-access",
  };
}

export function editDraft(task: ScheduledTask): ScheduledTaskDraft {
  return {
    task,
    threadId: task.threadId,
    title: task.title,
    prompt: task.prompt,
    projectId: task.projectId,
    modelSelection: task.modelSelection,
    modelSelectionIsExplicit: true,
    schedule: scheduleDraftForTask(task),
    workspace: task.workspaceStrategy.type,
    baseRef: task.workspaceStrategy.type === "worktree" ? task.workspaceStrategy.baseRef : "main",
    checkoutPath:
      task.workspaceStrategy.type === "existing_worktree"
        ? task.workspaceStrategy.worktreePath
        : "",
    enabled: task.enabled,
    startFromOrigin:
      task.workspaceStrategy.type === "worktree"
        ? (task.workspaceStrategy.startFromOrigin ?? false)
        : true,
    runtimeMode: task.runtimeMode,
  };
}

/** Until it is switched here, a pause from elsewhere stays: saving must not start the task again. */
export const scheduledTaskDraftEnabled = (
  draft: Pick<ScheduledTaskDraft, "enabled" | "enabledChosen">,
  live: Pick<ScheduledTask, "enabled"> | undefined,
): boolean => (draft.enabledChosen ? draft.enabled : (live?.enabled ?? draft.enabled));

/** What saving a draft sends, or why it cannot be saved yet. */
export function scheduledTaskInput(
  draft: ScheduledTaskDraft & { readonly interactionMode?: ProviderInteractionMode },
  current: {
    readonly config: Pick<ServerConfig, "scheduledMessages"> | null;
    /** The task as the server has it now, not as it was when the form opened. */
    readonly task: ScheduledTask | undefined;
    readonly projects: ReadonlyArray<{ readonly id: ProjectId }>;
  },
):
  | { readonly input: ScheduledTaskUpsertInput }
  | { readonly problem: { readonly title: string; readonly message: string } } {
  const stop = (title: string, message: string) => ({ problem: { title, message } });
  if (draft.schedule.mode === "once") {
    const unavailable = scheduledMessageUnavailableReason(current.config);
    if (unavailable) return stop("Update required", unavailable);
  }
  // Signatures are edited on desktop and web, so a newer edit there survives.
  const live = current.task?.schedule;
  const schedule = scheduleFromDraft(
    draft.schedule.mode === "webhook" && live?.type === "webhook"
      ? { ...draft.schedule, signature: live.signature }
      : draft.schedule,
  );
  const problem = scheduledTaskFormProblem({
    name: draft.title,
    prompt: draft.prompt,
    project: draft.projectId !== null,
    model: draft.modelSelection !== null,
    type: draft.schedule.mode,
    schedule,
    hasSecret: current.task?.webhook?.hasSecret === true,
    workspace: draft.workspace,
    checkoutPath: draft.checkoutPath,
  });
  if (problem) return { problem };
  if (!schedule || !draft.projectId || !draft.modelSelection)
    return stop("Scheduled task is incomplete", "Fill in Project and Model.");
  if (!current.projects.some((project) => project.id === draft.projectId))
    return stop("Project unavailable", "Choose a project on this computer.");
  const { task } = draft;
  // An account picked by name stays picked until the draft moves to another account.
  const accountPinned =
    draft.accountPinned ??
    (task?.accountPinned === true &&
      task.modelSelection.instanceId === draft.modelSelection.instanceId);
  return {
    input: {
      ...(task ? { id: task.id, requireExisting: true } : {}),
      title: draft.title.trim(),
      prompt: draft.prompt.trim(),
      projectId: draft.projectId,
      modelSelection: draft.modelSelection,
      ...(accountPinned ? { accountPinned } : {}),
      schedule,
      enabled: scheduledTaskDraftEnabled(draft, current.task),
      threadId: draft.threadId,
      ...(draft.autoModel === undefined ? {} : { autoModel: draft.autoModel }),
      workspaceStrategy:
        draft.workspace === "root"
          ? { type: "root" }
          : draft.workspace === "existing_worktree"
            ? { type: "existing_worktree", worktreePath: draft.checkoutPath.trim() }
            : {
                type: "worktree",
                baseRef: draft.baseRef.trim() || "main",
                startFromOrigin: draft.startFromOrigin,
              },
      runtimeMode: draft.runtimeMode,
      interactionMode: draft.interactionMode ?? task?.interactionMode ?? "default",
      creationSource: task?.creationSource ?? "mobile",
    },
  };
}

/** "9", "9:30", "9:30 pm" or "21:30" as the "HH:MM" a task stores; null when it is no time. */
export function parseTimeOfDay(text: string): string | null {
  const match = /^\s*(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?\s*$/i.exec(text);
  if (!match) return null;
  const half = match[3]?.toLowerCase()[0];
  let hours = Number(match[1]);
  const minutes = Number(match[2] ?? 0);
  if (minutes > 59 || hours > 23 || (half && (hours < 1 || hours > 12))) return null;
  if (half) hours = (hours % 12) + (half === "p" ? 12 : 0);
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}
