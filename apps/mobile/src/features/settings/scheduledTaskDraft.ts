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
import {
  intervalFromDraft,
  intervalTimes,
  INTERVAL_LIMITS_UPDATE,
  INVALID_INTERVAL_HOURS,
  omitUnsupportedScheduleClears,
  scheduledTaskFormProblem,
  scheduledTaskNameFromPrompt,
  scheduledTaskHasWebhookSecret,
  scheduledTaskMerge,
} from "@t3tools/client-runtime/scheduled-task-form";
import { parseMaxDeliveryAge } from "@t3tools/client-runtime/scheduled-task-webhook";
import { findAcpApprovalModes } from "@t3tools/shared/acpComposer";
import {
  resolveProjectSettings,
  type LegacyProjectSettingsFields,
} from "@t3tools/shared/projectSettings";
import {
  compatibleRuntimeModeForChoices,
  runtimeModeChoicesForSupportedModes,
} from "../threads/thread-settings-options";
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
  readonly savedRunAt?: string;
  readonly prepareWorkspace: boolean;
  readonly weekdays: ReadonlyArray<number>;
  readonly intervalMinutes: string;
  readonly intervalDays?: readonly number[];
  readonly limitHours?: boolean;
  readonly intervalStart: string;
  readonly intervalEnd: string;
  readonly runMissed?: boolean;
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
  ...intervalTimes(),
  signature: null,
  maxDeliveryAgeMinutes: "",
};

function defaultSchedule(now = Date.now()): ScheduleDraft {
  return {
    ...DEFAULT_SCHEDULE,
    onceAt: scheduledMessageLocalDateTime(now + 3_600_000),
    savedRunAt: scheduledMessageInstant(now + 3_600_000, now) ?? undefined,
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
        savedRunAt: task.schedule.runAt,
        prepareWorkspace: task.schedule.prepareWorkspace === true,
      };
    case "fixed_time":
      return {
        ...base,
        timeOfDay: task.schedule.timeOfDay,
        ...(task.schedule.runMissed === undefined ? {} : { runMissed: task.schedule.runMissed }),
        weekdays: task.schedule.weekdays?.length
          ? [...new Set(task.schedule.weekdays)].sort((a, b) => a - b)
          : [0, 1, 2, 3, 4, 5, 6],
      };
    case "interval":
      return {
        ...base,
        mode: "interval",
        ...(task.schedule.weekdays?.length ? { intervalDays: task.schedule.weekdays } : {}),
        ...(task.schedule.hours ? { limitHours: true } : {}),
        ...intervalTimes(task.schedule.hours),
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
    const runAt =
      draft.savedRunAt && scheduledMessageLocalDateTime(draft.savedRunAt) === draft.onceAt
        ? draft.savedRunAt
        : (scheduledMessageInstant(draft.onceAt) ?? scheduledMessageInstant(draft.onceAt, 0));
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
    const interval = intervalFromDraft(draft);
    return interval && Number(draft.intervalMinutes) >= 1 && Number.isSafeInteger(interval.everyMs)
      ? interval
      : null;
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
    ...(draft.runMissed === undefined ? {} : { runMissed: draft.runMissed }),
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
    draft.schedule.runMissed === true,
    draft.schedule.intervalDays?.length === 7
      ? undefined
      : draft.schedule.intervalDays && [...draft.schedule.intervalDays].sort((a, b) => a - b),
    draft.schedule.limitHours === true,
    draft.schedule.limitHours ? draft.schedule.intervalStart : null,
    draft.schedule.limitHours ? draft.schedule.intervalEnd : null,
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

/** Omit unchanged limits on an edit so the computer keeps even a concurrent change. */
function scheduleChanges(
  schedule: ScheduledTaskUpsertSchedule,
  before: ScheduledTask["schedule"] | undefined,
): ScheduledTaskUpsertSchedule {
  if (schedule.type === "interval" && before?.type === "interval") {
    const { hours, weekdays, ...rest } = schedule;
    const previousDays = [...new Set(before.weekdays)].sort((a, b) => a - b);
    return {
      ...rest,
      ...(hours !== before.hours && hours !== undefined ? { hours } : {}),
      ...(weekdays && weekdays.join() !== previousDays.join() ? { weekdays } : {}),
    };
  }
  if (
    schedule.type === "fixed_time" &&
    before?.type === "fixed_time" &&
    schedule.runMissed === before.runMissed
  ) {
    const { runMissed: _, ...rest } = schedule;
    return rest;
  }
  return schedule;
}

type EditableDraft = ScheduledTaskDraft & { readonly interactionMode?: ProviderInteractionMode };

/** Only compare controls for the active trigger. A change of trigger replaces its settings. */
function mergeDraft(local: EditableDraft, original: ScheduledTask, latest: ScheduledTask) {
  const { field, conflicts } = scheduledTaskMerge<EditableDraft>(
    editDraft(original),
    local,
    editDraft(latest),
  );
  const days = (value: readonly number[] | undefined) =>
    value && value.length !== 7 ? [...value].sort((a, b) => a - b) : undefined;
  let schedule = local.schedule;
  if (schedule.mode !== original.schedule.type || schedule.mode !== latest.schedule.type) {
    schedule = field("Schedule", (d) => d.schedule, scheduleFromDraft);
  } else if (schedule.mode === "interval") {
    const hours = field(
      "Hours",
      (d) => d.schedule,
      (s) => (s.limitHours ? [s.intervalStart, s.intervalEnd] : null),
    );
    schedule = {
      ...schedule,
      intervalMinutes: field("Interval", (d) => d.schedule.intervalMinutes, Number),
      intervalDays: field("Days", (d) => d.schedule.intervalDays, days),
      limitHours: hours.limitHours,
      intervalStart: hours.intervalStart,
      intervalEnd: hours.intervalEnd,
    };
  } else if (schedule.mode === "fixed_time") {
    schedule = {
      ...schedule,
      timeOfDay: field(
        "Time",
        (d) => d.schedule.timeOfDay,
        (v) => v.padStart(5, "0"),
      ),
      weekdays: field("Days", (d) => d.schedule.weekdays, days),
      runMissed: field("Missed runs", (d) => d.schedule.runMissed, Boolean),
    };
  } else if (schedule.mode === "webhook") {
    schedule = {
      ...schedule,
      maxDeliveryAgeMinutes: field(
        "Age limit",
        (d) => d.schedule.maxDeliveryAgeMinutes,
        parseMaxDeliveryAge,
      ),
      signature: latest.schedule.type === "webhook" ? latest.schedule.signature : null,
    };
  } else {
    schedule = field("Date and time", (d) => d.schedule, scheduleFromDraft);
  }
  const trim = (text: string) => text.trim();
  const workspace =
    local.workspace === original.workspaceStrategy.type &&
    local.workspace === latest.workspaceStrategy.type
      ? {
          baseRef: field("Base branch", (d) => d.baseRef, trim),
          checkoutPath: field("Checkout path", (d) => d.checkoutPath, trim),
          startFromOrigin: field("Start from origin", (d) => d.startFromOrigin),
        }
      : field("Workspace", (d) => ({
          workspace: d.workspace,
          baseRef: d.baseRef,
          checkoutPath: d.checkoutPath,
          startFromOrigin: d.startFromOrigin,
        }));
  const draft: EditableDraft = {
    ...local,
    ...workspace,
    task: latest,
    title: field("Name", (d) => d.title, trim),
    prompt: field("Prompt", (d) => d.prompt, trim),
    projectId: field("Project", (d) => d.projectId),
    threadId: field("Chat", (d) => d.threadId),
    modelSelection: field("Model", (d) => d.modelSelection),
    ...(local.accountPinned === undefined
      ? {}
      : {
          accountPinned: field("Account", (d) => d.accountPinned ?? d.task?.accountPinned === true),
        }),
    ...(local.autoModel === undefined
      ? {}
      : { autoModel: field("Auto", (d) => d.autoModel ?? d.task?.autoModel === true) }),
    runtimeMode: field("Permissions", (d) => d.runtimeMode),
    interactionMode: field("Mode", (d) => d.interactionMode ?? d.task?.interactionMode),
    enabled: scheduledTaskDraftEnabled(local, latest),
    schedule,
  };
  return { draft, conflicts };
}

function compatibleScheduledTaskRuntimeMode(
  draft: Pick<EditableDraft, "runtimeMode" | "modelSelection" | "threadId" | "schedule">,
  providers: ServerConfig["providers"] | undefined,
): RuntimeMode {
  if (
    (draft.threadId !== null && !draft.schedule.prepareWorkspace) ||
    !draft.modelSelection ||
    !providers?.length
  ) {
    return draft.runtimeMode;
  }
  const provider = providers.find((entry) => entry.instanceId === draft.modelSelection?.instanceId);
  if (!provider) return draft.runtimeMode;
  const model = provider.models.find((entry) => entry.slug === draft.modelSelection?.model);
  const approvalModes = findAcpApprovalModes(model?.capabilities?.optionDescriptors ?? []);
  const choices = runtimeModeChoicesForSupportedModes(
    provider.supportedRuntimeModes,
    provider.driver,
    approvalModes,
  );
  return compatibleRuntimeModeForChoices(draft.runtimeMode, choices);
}

/** What saving a draft sends, or why it cannot be saved yet. */
export function scheduledTaskInput(
  local: EditableDraft,
  current: {
    readonly config:
      | (Pick<
          ServerConfig,
          "scheduledMessages" | "scheduledTaskCatchUp" | "scheduledTaskIntervalLimits"
        > & { readonly providers?: ServerConfig["providers"] | undefined })
      | null;
    /** The task as the server has it now, not as it was when the form opened. */
    readonly task: ScheduledTask | undefined;
    readonly projects: ReadonlyArray<{ readonly id: ProjectId }>;
  },
):
  | { readonly input: ScheduledTaskUpsertInput }
  | {
      readonly problem: { readonly title: string; readonly message: string };
      readonly review?: EditableDraft;
    } {
  const stop = (title: string, message: string) => ({ problem: { title, message } });
  let draft = local;
  if (
    local.task &&
    current.task &&
    current.task.id === local.task.id &&
    (local.task.editMark === undefined || local.task.editMark !== current.task.editMark)
  ) {
    const merged = mergeDraft(local, local.task, current.task);
    draft = merged.draft;
    if (merged.conflicts.length) {
      return {
        ...stop(
          "Task changed elsewhere",
          `Review ${merged.conflicts.join(", ")}. Your edits are still here. Save again to use them.`,
        ),
        review: draft,
      };
    }
  }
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
  if (draft.schedule.mode === "interval") {
    if (draft.schedule.intervalDays?.length === 0)
      return stop("Invalid schedule", "Choose at least one day.");
    if (schedule === null && draft.schedule.limitHours && !intervalFromDraft(draft.schedule))
      return stop("Invalid hours", INVALID_INTERVAL_HOURS);
    if (
      schedule?.type === "interval" &&
      (schedule.hours || schedule.weekdays?.length) &&
      !current.config?.scheduledTaskIntervalLimits
    )
      return stop("Update required", INTERVAL_LIMITS_UPDATE);
  }
  if (
    schedule?.type === "fixed_time" &&
    schedule.runMissed &&
    !current.config?.scheduledTaskCatchUp
  )
    return stop("Update required", "Update SSHCode on this computer to run missed tasks.");
  const title = draft.title.trim() || scheduledTaskNameFromPrompt(draft.prompt);
  const problem = scheduledTaskFormProblem({
    name: title,
    prompt: draft.prompt,
    project: draft.projectId !== null,
    model: draft.modelSelection !== null,
    type: draft.schedule.mode,
    schedule,
    hasSecret: scheduledTaskHasWebhookSecret(current.task),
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
      ...(task
        ? {
            id: task.id,
            requireExisting: true,
            expectedEditMark: task.editMark,
          }
        : {}),
      title,
      prompt: draft.prompt.trim(),
      projectId: draft.projectId,
      modelSelection: draft.modelSelection,
      ...(accountPinned ? { accountPinned } : {}),
      schedule: scheduleChanges(
        omitUnsupportedScheduleClears(schedule, current.config),
        live?.type === task?.schedule?.type ? task?.schedule : undefined,
      ),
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
      runtimeMode: compatibleScheduledTaskRuntimeMode(draft, current.config?.providers),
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
