import {
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnItemId,
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  type ServerConfig,
  ProviderInstanceId,
  ScheduledTaskId,
  type ScheduledTask,
} from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { searchJumpTarget } from "@t3tools/client-runtime/state/thread-search";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { describe, expect, it, vi } from "vite-plus/test";

import type {
  SidebarProjectGroupMember,
  SidebarProjectSnapshot,
} from "../../sidebarProjectGrouping";
import { resolveSettingsScope, type SettingsScopeSearch } from "./settingsScope";

import { deriveProviderInstanceEntries } from "../../providerInstances";
import {
  isFinishedOnceTask,
  scheduledMessageLocalDateTime,
  splitScheduledTasks,
} from "@t3tools/client-runtime/scheduled-message";
import {
  createEmptyDraft,
  createNewTaskDraft,
  keepUnfinishedTask,
  scheduledTaskModelSelection,
  matchesScheduledTaskScope,
  scheduleFromDraft,
  mergeTaskDraft,
  taskToDraft,
  duplicateTaskDraft,
  missedRunLabel,
  connectedFirst,
  lastRunAttention,
  scheduledTaskOrder,
  scheduleLabel,
  relativeLabel,
  pastLabel,
  runHistoryLabel,
  runHistoryGroups,
  scheduledRunJump,
  nextRunLabel,
  onceLabel,
  missingWebhookUrlText,
} from "./scheduledTasksSettings.logic";

describe("scheduled task labels", () => {
  it("keeps webhook, interval and weekday labels identical outside the settings UI", () => {
    expect(
      scheduleLabel({ type: "webhook", signature: null, maxDeliveryAgeMinutes: null }, "12-hour"),
    ).toBe("On webhook");
    expect(scheduleLabel({ type: "interval", everyMs: 90_000 }, "12-hour")).toBe("Every 90 sec");
    expect(scheduleLabel({ type: "interval", everyMs: 900_000 }, "12-hour")).toBe("Every 15 min");
    expect(
      scheduleLabel(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2, 3, 4, 5] },
        "24-hour",
      ),
    ).toBe("Weekdays at 09:00");
    expect(
      scheduleLabel({ type: "fixed_time", timeOfDay: "17:30", weekdays: [0, 6] }, "12-hour"),
    ).toBe("Sun, Sat at 5:30 PM");
    expect(scheduleLabel({ type: "fixed_time", timeOfDay: "05:00" }, "12-hour")).toBe(
      "Daily at 5:00 AM",
    );
  });

  it("names an interval in its largest whole unit", () => {
    const label = (minutes: number) =>
      scheduleLabel({ type: "interval", everyMs: minutes * 60_000 }, "12-hour");
    expect([1, 60, 90, 120, 1440, 2880].map(label)).toEqual([
      "Every 1 min",
      "Every hour",
      "Every 90 min",
      "Every 2 hours",
      "Every day",
      "Every 2 days",
    ]);
  });

  it("puts what went wrong first, then what runs next, and paused tasks last", () => {
    const at = (hour: number) => new Date(2026, 11, 28, hour).toISOString();
    const entry = (id: string, fields: object = {}) => ({
      id: ScheduledTaskId.make(id),
      enabled: true,
      lastRunStatus: "never" as const,
      nextRunAt: null,
      ...fields,
    });
    expect(
      scheduledTaskOrder([
        entry("paused", { enabled: false, lastRunStatus: "failed" }),
        entry("webhook"),
        entry("evening", { nextRunAt: at(20) }),
        entry("morning", { nextRunAt: at(6), lastRunStatus: "succeeded" }),
        entry("missed", { nextRunAt: at(23), missedRunAt: at(1) }),
        entry("failed", { nextRunAt: at(22), lastRunStatus: "failed" }),
      ]),
    ).toEqual(["failed", "missed", "morning", "evening", "webhook", "paused"]);
  });

  it("adds the time here when the computer that runs it is in another time zone", () => {
    const daily = { type: "fixed_time", timeOfDay: "09:00" } as const;
    const here = (hour: number) => new Date(2026, 6, 2, hour, 0).toISOString();
    expect(scheduleLabel(daily, "12-hour", here(9))).toBe("Daily at 9:00 AM");
    expect(scheduleLabel(daily, "12-hour", here(6))).toBe("Daily at 9:00 AM (6:00 AM here)");
    expect(scheduleLabel(daily, "24-hour", here(15))).toBe("Daily at 09:00 (15:00 here)");
  });

  it("says which run was missed and why", () => {
    const now = new Date(2026, 11, 24, 11, 0).getTime();
    expect(missedRunLabel({}, "12-hour", now)).toBeNull();
    const missedRunAt = new Date(2026, 11, 24, 9, 0).toISOString();
    expect(missedRunLabel({ missedRunAt }, "12-hour", now)).toBe(
      "Missed Dec 24, 9:00 AM: the computer was off or asleep",
    );
  });

  it("dates a one-time task, with the year only when it isn't this one", () => {
    const runAt = new Date(2026, 11, 17, 12, 0).toISOString();
    const at = (year: number) => new Date(year, 11, 21).getTime();
    expect(onceLabel(runAt, "12-hour", at(2026))).toBe("Dec 17, 12:00 PM");
    expect(onceLabel(runAt, "12-hour", at(2027))).toBe("Dec 17, 2026, 12:00 PM");
  });

  it("does not promise a saved webhook task's URL after the next save", () => {
    const webhook = { type: "webhook", signature: null, maxDeliveryAgeMinutes: null } as const;
    expect(missingWebhookUrlText({ schedule: webhook })).toContain("may not see the URL");
    // Not saved yet, or saved with a time so far: the URL does come with the save.
    expect(missingWebhookUrlText(null)).toBe("The URL appears after you save.");
    expect(missingWebhookUrlText({ schedule: { type: "interval", everyMs: 420_000 } })).toBe(
      "The URL appears after you save.",
    );
  });

  it("formats future and missing run times without importing settings components", () => {
    const now = Date.parse("2026-10-26T10:00:00.000Z");
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      expect(relativeLabel(null)).toBe("Not scheduled");
      expect(relativeLabel(new Date(now + 30_000).toISOString())).toBe("in under a minute");
      expect(relativeLabel(new Date(now + 300_000).toISOString())).toBe("in 5m");
      // A task made 40 seconds into this minute that runs every 7 minutes.
      expect(relativeLabel(new Date(now + 460_000).toISOString())).toBe("in 7m");
      expect(relativeLabel(new Date(now + 7_200_000).toISOString())).toBe("in 2h");
    } finally {
      clock.mockRestore();
    }
  });
});

it("distinguishes a due task from a future run while waiting for the next schedule", () => {
  const now = Date.parse("2026-12-24T22:24:00.000Z");
  expect(nextRunLabel("2026-12-24T22:21:00.000Z", now)).toBe("Due 3m ago");
  expect(nextRunLabel("2026-12-24T22:24:00.000Z", now)).toBe("Due now");
  expect(nextRunLabel("2026-12-24T22:31:00.000Z", now)).toBe("Next run in 7m");
  expect(nextRunLabel(null, now)).toBe("Not scheduled");
});

it("sets an unanswered question and a failure apart from forty successes, each list by time", () => {
  const fine = Array.from({ length: 40 }, (_, id) => ({
    id,
    dispatchStatus: "dispatched" as const,
    runStatus: "completed" as const,
  }));
  const failed = { id: 40, dispatchStatus: "dispatched", runStatus: "failed" } as const;
  const open = { ...fine[0]!, id: 41, needs: "input" } as const;
  const offline = { id: 42, dispatchStatus: "failed", runStatus: null } as const;
  expect(runHistoryGroups([...fine, failed, open, offline])).toEqual([
    { title: "Failed or waiting", runs: [failed, open, offline] },
    { title: "Other runs", runs: fine },
  ]);
  expect(runHistoryGroups(fine)).toEqual([{ title: null, runs: fine }]);
  expect(runHistoryGroups([failed])).toEqual([{ title: null, runs: [failed] }]);
  expect(runHistoryGroups([])).toEqual([]);
});

it("opens the selected occurrence in a chat reused by the schedule", () => {
  const environment = EnvironmentId.make("computer");
  const run = {
    projectId: ProjectId.make("project"),
    threadId: ThreadId.make("chat"),
    messageId: MessageId.make("morning"),
    dispatchedAt: "2026-12-25T14:00:00.000Z",
    dispatchStatus: "dispatched",
    runStatus: "completed",
  } as const;
  for (const messageId of [run.messageId, MessageId.make("afternoon")]) {
    const match = scheduledRunJump(environment, { ...run, messageId });
    expect(match).toMatchObject({
      environmentId: environment,
      projectId: run.projectId,
      threadId: run.threadId,
      messageId,
    });
    // The destination selects the chat. The row may come from a fork's parent.
    expect(match && searchJumpTarget(match)).toEqual({
      sourceItemId: TurnItemId.make(messageId),
      messageId,
    });
  }
  expect(scheduledRunJump(environment, { ...run, dispatchStatus: "skipped" })).toBeNull();
  expect(scheduledRunJump(environment, { ...run, runStatus: "queued" })).toBeNull();
  const cancelled = { ...run, runStatus: "cancelled" } as const;
  expect(scheduledRunJump(environment, cancelled)).toBeNull();
  expect(
    scheduledRunJump(environment, { ...cancelled, retainQueuedMessage: true })?.messageId,
  ).toBe(run.messageId);
  expect(scheduledRunJump(environment, { ...run, runStatus: "rolled_back" })).toBeNull();
});

it("dates a catch-up by when the message went out and keeps its original slot", () => {
  const now = new Date(2026, 11, 26, 9, 5).getTime();
  const scheduledAt = new Date(2026, 11, 25, 9).toISOString();
  const sent = new Date(2026, 11, 26, 9).toISOString();
  const label = (dispatchedAt: string | null) =>
    runHistoryLabel({ trigger: "scheduled", scheduledAt, dispatchedAt }, "12-hour", now);
  expect(label(sent)).toBe("5m ago · scheduled for Dec 25, 9:00 AM");
  expect(label(null)).toBe("1d ago · scheduled");
  expect(label(scheduledAt)).toBe("1d ago · scheduled");
});

it("never says that a run from this minute is still to come", () => {
  // The page's clock stands at the start of the minute.
  const nowMs = Date.parse("2026-12-24T22:24:00.000Z");
  expect(pastLabel("2026-12-24T22:24:40.000Z", nowMs)).toBe("just now");
  expect(pastLabel("2026-12-24T22:26:30.000Z", nowMs)).toBe("just now");
  expect(pastLabel("2026-12-24T22:19:00.000Z", nowMs)).toBe("5m ago");
});

const laptopId = EnvironmentId.make("laptop");
const serverId = EnvironmentId.make("server");
const environments = [
  { environmentId: laptopId, label: "Laptop" },
  { environmentId: serverId, label: "Server" },
];

function member(id: string, environmentId: EnvironmentId): SidebarProjectGroupMember {
  return {
    id: ProjectId.make(id),
    environmentId,
    title: "SSHCode",
    workspaceRoot: `/repos/${id}`,
    physicalProjectKey: `${environmentId}:/repos/${id}`,
    environmentLabel:
      environments.find((environment) => environment.environmentId === environmentId)?.label ??
      null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-09-07T00:00:00.000Z",
    updatedAt: "2026-09-07T00:00:00.000Z",
  };
}

const first = member("first", laptopId);
const second = member("second", laptopId);
const third = member("third", serverId);
const other = member("other", serverId);

function group(
  projectKey: string,
  members: readonly SidebarProjectGroupMember[],
): SidebarProjectSnapshot {
  return {
    ...members[0]!,
    projectKey,
    displayName: projectKey,
    memberProjects: members,
    memberProjectRefs: members.map((project) => ({
      environmentId: project.environmentId,
      projectId: project.id,
    })),
    groupedProjectCount: members.length,
    environmentPresence: "mixed",
    allRemoteMembersAreDesktopLocal: false,
    allRemoteMembersAreWsl: false,
    remoteEnvironmentLabels: [],
  };
}

// Project IDs are environment-local. This unrelated server checkout deliberately
// shares an ID with a laptop checkout in the selected group.
const sameIdElsewhere = member("first", serverId);
const groups = [group("t3code", [first, second, third]), group("other", [other, sameIdElsewhere])];
const tasks = [first, second, third, other, sameIdElsewhere].map((project, index) => ({
  id: `task-${index}`,
  environmentId: project.environmentId,
  projectId: project.id,
}));

describe("scheduled task settings scope", () => {
  it.each<{ search: SettingsScopeSearch; expected: string[] }>([
    { search: {}, expected: ["task-0", "task-1", "task-2", "task-3", "task-4"] },
    { search: { machine: laptopId }, expected: ["task-0", "task-1"] },
    { search: { project: "t3code" }, expected: ["task-0", "task-1", "task-2"] },
    { search: { project: "t3code", machine: serverId }, expected: ["task-2"] },
    { search: { project: "t3code", checkout: second.physicalProjectKey }, expected: ["task-1"] },
    { search: { project: "missing" }, expected: [] },
    { search: { machine: "removed" }, expected: [] },
    { search: { project: "t3code", checkout: "removed" }, expected: [] },
    { search: { project: "other", machine: laptopId }, expected: [] },
  ])("lists only matching tasks for $search", ({ search, expected }) => {
    const scope = resolveSettingsScope(search, groups, environments);
    expect(
      tasks
        .filter((task) => matchesScheduledTaskScope(scope, task.environmentId, task.projectId))
        .map((task) => task.id),
    ).toEqual(expected);
  });

  it("keeps tasks with removed projects manageable at environment scope", () => {
    const removedProject = ProjectId.make("removed");
    expect(
      matchesScheduledTaskScope(
        resolveSettingsScope({}, groups, environments),
        laptopId,
        removedProject,
      ),
    ).toBe(true);
    expect(
      matchesScheduledTaskScope(
        resolveSettingsScope({ project: "t3code" }, groups, environments),
        laptopId,
        removedProject,
      ),
    ).toBe(false);
  });

  it("does not offer an unrelated environment's same-ID project when creating a task", () => {
    const scope = resolveSettingsScope({ project: "t3code" }, groups, environments);
    const serverProjects = [third, other, sameIdElsewhere];
    expect(
      serverProjects.filter((project) => matchesScheduledTaskScope(scope, serverId, project.id)),
    ).toEqual([third]);
  });
});

const legacyTask: ScheduledTask = {
  id: ScheduledTaskId.make("legacy-task"),
  title: "Review issues",
  prompt: "Review open issues",
  enabled: true,
  schedule: { type: "interval", everyMs: 60_000 },
  projectId: ProjectId.make("project"),
  threadId: null,
  workspaceStrategy: { type: "worktree", baseRef: "release" },
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  createdBy: "user",
  creationSource: "web",
  createdAt: "2026-09-17T00:00:00.000Z",
  updatedAt: "2026-09-17T00:00:00.000Z",
  nextRunAt: null,
  lastRunAt: null,
  lastRunStatus: "never",
  lastRunError: null,
  runCount: 0,
};

it.each([undefined, false, true])(
  "initializes the scheduled editor with account pin %s",
  (accountPinned) => {
    const draft = taskToDraft({
      ...legacyTask,
      ...(accountPinned === undefined ? {} : { accountPinned }),
    });
    expect(draft.accountPinned).toBe(accountPinned === true);
  },
);

describe("editing scheduled task branch settings", () => {
  it("shows a saved time whose hour has one digit", () => {
    const draft = taskToDraft({
      ...legacyTask,
      schedule: { type: "fixed_time", timeOfDay: "5:00" },
    });
    expect(draft.timeOfDay).toBe("05:00");
  });

  it("keeps a task on Auto while it is edited", () => {
    expect(taskToDraft({ ...legacyTask, autoModel: true }).autoModel).toBe(true);
    expect(taskToDraft(legacyTask).autoModel).toBe(false);
  });

  it("sees no conflict when two windows switch the same limits off", () => {
    const base = { ...taskToDraft(legacyTask), limitHours: true, intervalDays: new Set([1]) };
    const here = {
      ...base,
      title: "Mine",
      limitHours: false,
      intervalDays: new Set([0, 1, 2, 3, 4, 5, 6]),
    };
    const { limitHours: _hours, intervalDays: _days, ...there } = base;
    expect(mergeTaskDraft(base, here, there)).toMatchObject({
      conflicts: [],
      draft: { title: "Mine", limitHours: false },
    });
    expect(mergeTaskDraft(base, here, { ...there, baseRef: "other" })).toEqual({
      conflicts: ["Run settings"],
      draft: null,
    });
  });

  it("keeps an omitted origin flag on the local base branch", () => {
    const draft = taskToDraft(legacyTask);
    expect(draft.baseRef).toBe("release");
    expect(draft.startFromOrigin).toBe(false);
  });

  it.each([true, false])("preserves an explicit origin flag of %s", (startFromOrigin) => {
    const draft = taskToDraft({
      ...legacyTask,
      workspaceStrategy: { type: "worktree", baseRef: "release", startFromOrigin },
    });
    expect(draft.startFromOrigin).toBe(startFromOrigin);
  });
});

describe("webhook scheduled tasks", () => {
  const signature = { header: "x-signature", encoding: "base64", prefix: "" } as const;
  const webhookTask: ScheduledTask = {
    ...legacyTask,
    schedule: { type: "webhook", signature },
    webhook: { path: "/api/hooks/legacy-task/token", url: null, hasSecret: true },
  };

  it("keeps a stored secret when the secret field is left blank", () => {
    const draft = taskToDraft(webhookTask);
    expect(draft.scheduleMode).toBe("webhook");
    expect(draft.signatureSecret).toBe("");
    expect(scheduleFromDraft(draft)).toEqual({
      type: "webhook",
      signature,
      maxDeliveryAgeMinutes: null,
    });
    expect(scheduleFromDraft({ ...draft, signatureSecret: " new " })).toEqual({
      type: "webhook",
      signature: { ...signature, secret: "new" },
      maxDeliveryAgeMinutes: null,
    });
  });

  it("drops the signature when it is switched off and offers GitHub's settings", () => {
    const draft = taskToDraft({ ...webhookTask, schedule: { type: "webhook", signature: null } });
    expect(draft.signatureEnabled).toBe(false);
    expect(draft.signatureHeader).toBe("x-hub-signature-256");
    expect(scheduleFromDraft(draft)).toEqual({
      type: "webhook",
      signature: null,
      maxDeliveryAgeMinutes: null,
    });
  });

  it("round-trips the max age, treats blank as no limit, and rejects an invalid limit", () => {
    const draft = taskToDraft({
      ...webhookTask,
      schedule: { type: "webhook", signature: null, maxDeliveryAgeMinutes: 90 },
    });
    expect(draft.maxDeliveryAgeMinutes).toBe("90");
    expect(scheduleFromDraft(draft)).toMatchObject({ maxDeliveryAgeMinutes: 90 });
    for (const blank of ["", "  "]) {
      expect(scheduleFromDraft({ ...draft, maxDeliveryAgeMinutes: blank })).toMatchObject({
        maxDeliveryAgeMinutes: null,
      });
    }
    for (const invalid of ["0", "-5", "1.5", "abc", "1441"]) {
      expect(scheduleFromDraft({ ...draft, maxDeliveryAgeMinutes: invalid })).toBeNull();
    }
  });
});

it("does not pick a time of its own when the time was cleared", () => {
  const draft = createEmptyDraft("project");
  expect(scheduleFromDraft(draft)).toMatchObject({ type: "fixed_time", timeOfDay: "09:00" });
  expect(scheduleFromDraft({ ...draft, timeOfDay: "" })).toBeNull();
});

describe("scheduled task model defaults", () => {
  const instanceId = ProviderInstanceId.make("codex");
  const projectId = ProjectId.make("project");
  const environmentSelection = {
    instanceId,
    model: "environment-model",
    options: [{ id: "reasoning", value: "high" }],
  };
  const projectSelection = { instanceId, model: "project-model" };
  const config = {
    settings: { ...DEFAULT_SERVER_SETTINGS, defaultModelSelection: environmentSelection },
    providers: [
      {
        instanceId,
        driver: "codex",
        displayName: "Codex",
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        models: [
          { slug: "first-model", name: "First", isCustom: false, capabilities: null },
          {
            slug: "catalog-default",
            name: "Default",
            isDefault: true,
            isCustom: false,
            capabilities: null,
          },
          { slug: "environment-model", name: "Environment", isCustom: false, capabilities: null },
          { slug: "project-model", name: "Project", isCustom: false, capabilities: null },
        ],
      },
    ],
  } as unknown as ServerConfig;
  const options = (value: Pick<ServerConfig, "settings" | "providers">) =>
    getCustomModelOptionsByInstance(
      {
        ...DEFAULT_UNIFIED_SETTINGS,
        providerInstances: value.settings.providerInstances,
        providerModelPreferences: value.settings.providerModelPreferences ?? {},
      },
      value.providers,
    );
  const resolve = (
    value: ServerConfig,
    project: { id: typeof projectId; defaultModelSelection?: typeof projectSelection } | null,
  ) =>
    scheduledTaskModelSelection(
      value.settings,
      project,
      deriveProviderInstanceEntries(value.providers),
      options(value),
    );
  it("skips hidden defaults on new tasks while keeping the model of a saved task", () => {
    const instanceId = ProviderInstanceId.make("orchard");
    const saved = { instanceId, model: "pear", options: [{ id: "effort", value: "high" }] };
    const entries = deriveProviderInstanceEntries([
      {
        ...config.providers[0]!,
        instanceId,
        driver: ProviderDriverKind.make("orchard"),
        displayName: "Orchard",
        models: [
          { slug: "pear", name: "Pear", isDefault: true, isCustom: false, capabilities: null },
          { slug: "plum", name: "Plum", isCustom: false, capabilities: null },
        ],
      },
    ]);
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      defaultModelSelection: saved,
      providerModelPreferences: { [instanceId]: { hiddenModels: ["pear"], modelOrder: [] } },
    };
    const providers = entries.map((entry) => entry.snapshot);
    const listed = options({ settings, providers });
    expect(
      scheduledTaskModelSelection(settings, null, entries, listed, {
        selection: saved,
        accountPinned: false,
      }),
    ).toEqual(saved);
    expect(scheduledTaskModelSelection(settings, null, entries, listed)).toEqual({
      instanceId,
      model: "plum",
    });
    const allHidden = {
      ...settings,
      defaultModelSelection: null,
      providerModelPreferences: {
        [instanceId]: { hiddenModels: ["pear", "plum"], modelOrder: [] },
      },
    };
    expect(
      scheduledTaskModelSelection(
        allHidden,
        null,
        entries,
        options({ settings: allHidden, providers }),
      ),
    ).toBeNull();
  });

  it("retains a stored schedule pin when editing while that account is unavailable", () => {
    const selection = {
      instanceId: ProviderInstanceId.make("codex_work"),
      model: "Sol",
      options: [{ id: "serviceTier", value: "ultrafast" }],
    };
    const entries = deriveProviderInstanceEntries(config.providers);
    expect(
      scheduledTaskModelSelection(config.settings, null, entries, options(config), {
        selection,
        accountPinned: true,
      }),
    ).toEqual(selection);
    expect(
      scheduledTaskModelSelection(config.settings, null, entries, options(config), {
        selection,
        accountPinned: false,
      }),
    ).toEqual(environmentSelection);
  });
  it("uses the environment default with its provider options", () => {
    expect(resolve(config, { id: projectId })).toEqual(environmentSelection);
  });
  it("prefers the project's configured model", () => {
    expect(resolve(config, { id: projectId, defaultModelSelection: projectSelection })).toEqual(
      projectSelection,
    );
    expect(
      resolve(
        {
          ...config,
          settings: {
            ...config.settings,
            projectSettingsOverrides: {
              [projectId]: { defaultModelSelection: projectSelection },
            },
          },
        },
        { id: projectId },
      ),
    ).toEqual(projectSelection);
  });
  it("uses the advertised default instead of catalog order when no default is configured", () => {
    expect(
      resolve({ ...config, settings: { ...config.settings, defaultModelSelection: null } }, null),
    ).toEqual({ instanceId, model: "catalog-default" });
  });
  it("falls back to the environment default when the project provider is unavailable", () => {
    expect(
      resolve(config, {
        id: projectId,
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("unavailable"),
          model: "missing",
        },
      }),
    ).toEqual(environmentSelection);
  });
  it("keeps the configured effort when the current model is listed by an alias", () => {
    const provider = config.providers[0]!;
    const renamed = {
      ...provider.models[2]!,
      slug: "renamed",
      aliases: [environmentSelection.model],
    };
    const providers = [{ ...provider, models: [provider.models[1]!, renamed] }];
    expect(resolve({ ...config, providers }, null)).toEqual({
      ...environmentSelection,
      model: "renamed",
    });
  });

  it("uses a listed model for a new task after the default disappeared", () => {
    const { settings, providers } = config;
    const removed = { instanceId, model: "retired" };
    expect(
      resolve({ ...config, settings: { ...settings, defaultModelSelection: removed } }, null),
    ).toEqual({
      instanceId,
      model: "catalog-default",
    });
    expect(
      scheduledTaskModelSelection(
        settings,
        null,
        deriveProviderInstanceEntries(providers),
        options(config),
        {
          selection: removed,
          accountPinned: false,
        },
      ),
    ).toEqual(removed);
  });

  it("tracks custom model edits before the provider refreshes", () => {
    const custom = { instanceId, model: "local" };
    const settings = { ...config.settings, defaultModelSelection: custom };
    const providers = [
      {
        ...config.providers[0]!,
        models: [
          ...config.providers[0]!.models,
          { slug: "local", name: "Local", isCustom: true, capabilities: null },
        ],
      },
    ];
    expect(resolve({ ...config, providers, settings }, null)).toEqual({
      instanceId,
      model: "catalog-default",
    });
    expect(
      resolve(
        {
          ...config,
          settings: {
            ...settings,
            providerInstances: {
              [instanceId]: {
                driver: ProviderDriverKind.make("codex"),
                config: { customModels: ["local"] },
              },
            },
          },
        },
        null,
      ),
    ).toEqual(custom);
  });

  it("does not default to the cached models of a broken provider", () => {
    const working = ProviderInstanceId.make("other");
    const providers = [
      { ...config.providers[0]!, status: "error" as const },
      { ...config.providers[0]!, instanceId: working },
    ];
    expect(resolve({ ...config, providers }, null)).toEqual({
      instanceId: working,
      model: "catalog-default",
    });
  });

  it("does not choose an implicit model on a disabled provider", () => {
    expect(
      resolve(
        {
          ...config,
          providers: config.providers.map((provider) => ({ ...provider, enabled: false })),
        },
        null,
      ),
    ).toBeNull();
  });
});

it("round trips a scheduled message without changing its target workspace intent", () => {
  const task = {
    ...legacyTask,
    schedule: { type: "once" as const, runAt: "2027-01-15T14:30:00.000Z", prepareWorkspace: true },
  };
  expect(scheduleFromDraft(taskToDraft(task))).toEqual(task.schedule);
  expect(scheduleLabel(task.schedule, "12-hour")).toContain("Once");
});

it("duplicates a future time exactly and asks for a new time after it passes", () => {
  const schedule = { type: "once" as const, runAt: "2027-01-15T14:30:45.123Z" };
  const task = { ...legacyTask, schedule };
  const due = Date.parse(schedule.runAt);
  expect(scheduleFromDraft(duplicateTaskDraft(task, due - 1))).toEqual(schedule);
  expect(scheduleFromDraft(duplicateTaskDraft(task, due))).toBeNull();
});

it("keeps the exact run time when only the name of a one-time task changes", () => {
  const schedule = { type: "once" as const, runAt: "2027-01-15T14:30:45.123Z" };
  const draft = { ...taskToDraft({ ...legacyTask, schedule }), title: "New name" };
  expect(scheduleFromDraft(draft)).toEqual(schedule);

  const later = "2027-01-15T14:35:00.000Z";
  expect(scheduleFromDraft({ ...draft, onceAt: scheduledMessageLocalDateTime(later) })).toEqual({
    type: "once",
    runAt: later,
  });
});

it("computes empty draft one-shot default from the current time rather than module load time", () => {
  const later = Date.parse("2030-06-15T12:00:00.000Z");
  const clock = vi.spyOn(Date, "now").mockReturnValue(later);
  try {
    expect(createEmptyDraft("project-1").onceAt).toBe(
      scheduledMessageLocalDateTime(later + 3_600_000),
    );
  } finally {
    clock.mockRestore();
  }
});

describe("finished one-time tasks", () => {
  const now = Date.parse("2026-10-31T12:00:00.000Z");
  const once = (runAt: string, changes: Partial<ScheduledTask> = {}): ScheduledTask => ({
    ...legacyTask,
    schedule: { type: "once", runAt },
    ...changes,
  });

  it("counts a past one-time task as finished once it ran or was paused", () => {
    const past = "2026-10-30T15:00:00.000Z";
    expect(isFinishedOnceTask(once(past, { lastRunStatus: "succeeded", runCount: 1 }), now)).toBe(
      true,
    );
    expect(isFinishedOnceTask(once(past, { enabled: false }), now)).toBe(true);
  });

  it("counts a one-time task sent early via Send now as finished before its scheduled time", () => {
    const future = "2026-11-02T15:00:00.000Z";
    const sentEarly = once(future, {
      nextRunAt: null,
      lastRunStatus: "succeeded",
      lastRunAt: "2026-10-31T11:55:00.000Z",
      runCount: 1,
    });
    expect(isFinishedOnceTask(sentEarly, now)).toBe(true);
    // A paused future one-time task that has not run yet is still resumable, so it stays active.
    expect(isFinishedOnceTask(once(future, { enabled: false, nextRunAt: null }), now)).toBe(false);
  });

  it("keeps upcoming, overdue, running and failed ones", () => {
    const past = "2026-10-30T15:00:00.000Z";
    expect(
      isFinishedOnceTask(
        once("2026-11-01T04:00:00.000Z", { nextRunAt: "2026-11-01T04:00:00.000Z" }),
        now,
      ),
    ).toBe(false);
    // Overdue: still waiting to be delivered.
    expect(isFinishedOnceTask(once(past, { nextRunAt: past }), now)).toBe(false);
    expect(isFinishedOnceTask(once(past, { lastRunStatus: "running" }), now)).toBe(false);
    expect(isFinishedOnceTask(once(past, { lastRunStatus: "failed", runCount: 1 }), now)).toBe(
      false,
    );
    expect(isFinishedOnceTask(legacyTask, now)).toBe(false);
  });

  it("lists finished ones apart, the latest first, and leaves the rest in order", () => {
    const sent = { lastRunStatus: "succeeded" as const, runCount: 1 };
    const older = once("2026-10-29T15:00:00.000Z", sent);
    const newer = once("2026-10-30T15:00:00.000Z", sent);
    const failed = once("2026-10-28T15:00:00.000Z", { lastRunStatus: "failed", runCount: 1 });
    expect(splitScheduledTasks([older, failed, newer, legacyTask], now)).toEqual({
      scheduled: [failed, legacyTask],
      finished: [newer, older],
    });
  });
});

describe("a new task closed before it was saved", () => {
  it("comes back with its name and prompt, on the project that is open then", () => {
    keepUnfinishedTask({ ...createEmptyDraft("old"), title: "Nightly", prompt: "Read the logs" });
    expect(createNewTaskDraft("open")).toMatchObject({
      title: "Nightly",
      prompt: "Read the logs",
      projectId: "open",
      editingId: null,
    });
    keepUnfinishedTask(null);
    expect(createNewTaskDraft("open")).toMatchObject({ title: "", prompt: "" });
  });
});

it("shows interval limits and keeps them through an edit", () => {
  const schedule = {
    type: "interval",
    everyMs: 900_000,
    hours: "22:00-02:00",
    weekdays: [1, 5],
  } as const;
  const draft = taskToDraft({ ...legacyTask, schedule });
  expect(scheduleFromDraft(draft)).toEqual(schedule);
  expect(scheduleLabel(schedule, "12-hour")).toBe("Every 15 min · Mon, Fri · 10:00 PM–2:00 AM");
  expect(scheduleFromDraft({ ...createEmptyDraft("test"), scheduleMode: "interval" })).toEqual({
    type: "interval",
    everyMs: 900_000,
  });
});

it("keeps the next hour as the one-time default when clocks go back", () => {
  vi.stubEnv("TZ", "America/New_York");
  vi.useFakeTimers({ now: Date.parse("2027-11-07T05:30:20Z"), toFake: ["Date"] });
  try {
    expect(scheduleFromDraft({ ...createEmptyDraft("project"), scheduleMode: "once" })).toEqual({
      type: "once",
      runAt: "2027-11-07T06:30:00.000Z",
    });
  } finally {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  }
});

it("puts computers that are away below those whose tasks can be read, each in its usual order", () => {
  const computer = (name: string, phase: string) => ({ name, connection: { phase } });
  const order = connectedFirst([
    computer("Workstation", "connected"),
    computer("Basement", "error"),
    computer("Laptop", "connected"),
    computer("Attic", "connecting"),
  ]);
  expect(order.map(({ name }) => name)).toEqual(["Workstation", "Laptop", "Basement", "Attic"]);
});

it("says of the latest run what the chat list says of its chat, and nothing while all is well", () => {
  const chat = (shell: object) =>
    lastRunAttention({
      runtime: null,
      latestRun: null,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      hasActionableProposedPlan: false,
      pendingBackgroundTasks: [],
      ...shell,
    } as never);
  expect(lastRunAttention(null)).toBeNull();
  expect(chat({ runtime: { status: "idle" }, latestRun: { status: "completed" } })).toBeNull();
  expect(chat({ runtime: { status: "running" } })).toBeNull();
  expect(chat({ runtime: { status: "failed" }, latestRun: { status: "failed" } })).toBe(
    "Last run failed",
  );
  expect(chat({ hasPendingApprovals: true })).toBe("Last run needs approval");
  expect(chat({ hasPendingUserInput: true })).toBe("Last run needs you");
});

it("puts a task whose latest run needs a look above those that only run next", () => {
  const task = (id: string, nextRunAt: string) => ({
    id: id as never,
    enabled: true,
    lastRunStatus: "succeeded" as const,
    nextRunAt,
  });
  const tasks = [
    task("soon", "2026-12-28T06:00:00.000Z"),
    task("broken", "2026-12-28T09:00:00.000Z"),
  ];
  expect(scheduledTaskOrder(tasks, ({ id }) => id === "broken")).toEqual(["broken", "soon"]);
});
