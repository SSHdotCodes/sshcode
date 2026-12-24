import {
  EnvironmentId,
  ProjectId,
  DEFAULT_SERVER_SETTINGS,
  type ServerConfig,
  ProviderInstanceId,
  ScheduledTaskId,
  type ScheduledTask,
} from "@t3tools/contracts";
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
  scheduledTaskModelSelection,
  matchesScheduledTaskScope,
  scheduleFromDraft,
  taskToDraft,
  scheduleLabel,
  relativeLabel,
  onceLabel,
  missingScheduledTaskFieldsMessage,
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

  it("dates a one-time task, with the year only when it isn't this one", () => {
    const runAt = new Date(2026, 11, 17, 12, 0).toISOString();
    const at = (year: number) => new Date(year, 11, 21).getTime();
    expect(onceLabel(runAt, "12-hour", at(2026))).toBe("Dec 17, 12:00 PM");
    expect(onceLabel(runAt, "12-hour", at(2027))).toBe("Dec 17, 2026, 12:00 PM");
  });

  it("formats future and missing run times without importing settings components", () => {
    const now = Date.parse("2026-10-26T10:00:00.000Z");
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      expect(relativeLabel(null)).toBe("Not scheduled");
      expect(relativeLabel(new Date(now + 30_000).toISOString())).toBe("in under a minute");
      expect(relativeLabel(new Date(now + 300_000).toISOString())).toBe("in 5m");
      expect(relativeLabel(new Date(now + 7_200_000).toISOString())).toBe("in 2h");
    } finally {
      clock.mockRestore();
    }
  });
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
  const resolve = (
    value: ServerConfig,
    project: { id: typeof projectId; defaultModelSelection?: typeof projectSelection } | null,
  ) =>
    scheduledTaskModelSelection(
      value.settings,
      project,
      deriveProviderInstanceEntries(value.providers),
    );
  it("retains a stored schedule pin when editing while that account is unavailable", () => {
    const selection = {
      instanceId: ProviderInstanceId.make("codex_work"),
      model: "Sol",
      options: [{ id: "serviceTier", value: "ultrafast" }],
    };
    const entries = deriveProviderInstanceEntries(config.providers);
    expect(
      scheduledTaskModelSelection(config.settings, null, entries, {
        selection,
        accountPinned: true,
      }),
    ).toEqual(selection);
    expect(
      scheduledTaskModelSelection(config.settings, null, entries, {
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

describe("missingScheduledTaskFieldsMessage", () => {
  it("names only the missing fields, by their labels on the form", () => {
    const filled = { name: "Nightly", prompt: "Run it", project: true, model: true };
    expect(missingScheduledTaskFieldsMessage(filled)).toBeNull();
    expect(missingScheduledTaskFieldsMessage({ ...filled, name: "  " })).toBe("Fill in Name.");
    expect(missingScheduledTaskFieldsMessage({ ...filled, name: "", prompt: "" })).toBe(
      "Fill in Name and Prompt.",
    );
    expect(
      missingScheduledTaskFieldsMessage({ name: "", prompt: "", project: false, model: false }),
    ).toBe("Fill in Name, Project, Prompt, and Model.");
  });
});
