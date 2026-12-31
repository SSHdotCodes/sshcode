import { describe, expect, it, vi } from "vite-plus/test";
import { scheduledMessageLocalDateTime } from "@t3tools/client-runtime/scheduled-message";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerConfig,
  ProviderDriverKind,
  ProviderInstanceId,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
  type ScheduledTask,
} from "@t3tools/contracts";
import {
  scheduledTaskDefaultModel,
  createDraft,
  editDraft,
  DEFAULT_SCHEDULE,
  hasScheduledTaskDraftChanges,
  scheduleDraftForTask,
  scheduleFromDraft,
  scheduledTaskInput,
  parseTimeOfDay,
} from "./scheduledTaskDraft";

describe("scheduleDraftForTask", () => {
  it("opens legacy sub-minute schedules at the writable minimum", () => {
    const draft = scheduleDraftForTask({ schedule: { type: "interval", everyMs: 30_000 } });
    expect(draft.intervalMinutes).toBe("1");
    expect(scheduleFromDraft(draft)).toEqual({ type: "interval", everyMs: 60_000 });
  });

  it("preserves valid fractional-minute schedules through an edit", () => {
    const schedule = { type: "interval" as const, everyMs: 65_000 };
    expect(scheduleFromDraft(scheduleDraftForTask({ schedule }))).toEqual(schedule);
  });

  it.each([
    { type: "interval", everyMs: 65_000, weekdays: [1, 5], hours: "22:00-02:00" },
    { type: "fixed_time", timeOfDay: "08:00", weekdays: [2], runMissed: true },
  ] as const)("opens and restores a saved $type schedule with its limits", (schedule) => {
    const draft = scheduleDraftForTask({ schedule });
    expect(scheduleFromDraft(JSON.parse(JSON.stringify(draft)))).toEqual(schedule);
  });

  it("distinguishes clearing limits from leaving them alone", () => {
    const initial = createDraft(null, null);
    const draft = scheduleDraftForTask({
      schedule: { type: "interval", everyMs: 60_000, weekdays: [2], hours: "08:00-17:00" },
    });
    const cleared = { ...draft, intervalDays: [0, 1, 2, 3, 4, 5, 6], limitHours: false };
    expect(scheduleFromDraft(cleared)).toEqual({
      type: "interval",
      everyMs: 60_000,
      weekdays: [],
      hours: null,
    });
    for (const patch of [{ limitHours: false }, { intervalDays: [5] }, { intervalEnd: "04:00" }]) {
      expect(
        hasScheduledTaskDraftChanges(
          { ...initial, schedule: draft },
          { ...initial, schedule: { ...draft, ...patch } },
        ),
      ).toBe(true);
    }
    expect(scheduleFromDraft({ ...draft, intervalEnd: "08:00" })).toBeNull();
    expect(scheduleFromDraft({ ...draft, intervalDays: [] })).toBeNull();
    const catchUp = { ...initial.schedule, runMissed: true };
    expect(hasScheduledTaskDraftChanges(initial, { ...initial, schedule: catchUp })).toBe(true);
    expect(scheduleFromDraft({ ...catchUp, runMissed: false })).toMatchObject({ runMissed: false });
  });

  it("round-trips a webhook schedule without a signature", () => {
    const draft = scheduleDraftForTask({ schedule: { type: "webhook", signature: null } });
    expect(draft.mode).toBe("webhook");
    expect(scheduleFromDraft(draft)).toEqual({
      type: "webhook",
      signature: null,
      maxDeliveryAgeMinutes: null,
    });
  });

  it("round-trips a webhook max age and treats blank input as no limit", () => {
    const draft = scheduleDraftForTask({
      schedule: { type: "webhook", signature: null, maxDeliveryAgeMinutes: 45 },
    });
    expect(draft.maxDeliveryAgeMinutes).toBe("45");
    expect(scheduleFromDraft(draft)).toMatchObject({ maxDeliveryAgeMinutes: 45 });
    // An invalid limit is an invalid schedule, never a silently removed one.
    expect(scheduleFromDraft({ ...draft, maxDeliveryAgeMinutes: "1.5" })).toBeNull();
    expect(scheduleFromDraft({ ...draft, maxDeliveryAgeMinutes: "0" })).toBeNull();
    expect(scheduleFromDraft({ ...draft, maxDeliveryAgeMinutes: "" })).toMatchObject({
      maxDeliveryAgeMinutes: null,
    });
  });

  it("keeps a webhook signature on save without sending a secret", () => {
    const signature = {
      header: "x-hub-signature-256",
      encoding: "hex" as const,
      prefix: "sha256=",
    };
    const saved = scheduleFromDraft(
      scheduleDraftForTask({ schedule: { type: "webhook", signature } }),
    );
    expect(saved).toEqual({ type: "webhook", signature, maxDeliveryAgeMinutes: null });
    expect(saved?.type === "webhook" && saved.signature && "secret" in saved.signature).toBe(false);
  });
});

describe("hasScheduledTaskDraftChanges", () => {
  it("leaves an untouched form clean and clears changes when edits are reverted", () => {
    const initial = createDraft(null, null);
    const edited = { ...initial, prompt: "Review open issues" };
    expect(hasScheduledTaskDraftChanges(initial, createDraft(null, null))).toBe(false);
    expect(hasScheduledTaskDraftChanges(initial, edited)).toBe(true);
    expect(hasScheduledTaskDraftChanges(initial, { ...edited, prompt: initial.prompt })).toBe(
      false,
    );
  });

  it("keeps invalid, unsaved schedule input dirty", () => {
    const initial = createDraft(null, null);
    expect(
      hasScheduledTaskDraftChanges(initial, {
        ...initial,
        schedule: { ...initial.schedule, weekdays: [] },
      }),
    ).toBe(true);
  });

  it("does not warn after deselecting and reselecting the same weekdays", () => {
    const initial = createDraft(null, null);
    expect(
      hasScheduledTaskDraftChanges(initial, {
        ...initial,
        schedule: { ...initial.schedule, weekdays: [2, 3, 4, 5, 1] },
      }),
    ).toBe(false);
  });

  it("detects changes from the branch and model pickers", () => {
    const initial = createDraft(null, {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
      options: [
        { id: "effort", value: "high" },
        { id: "fastMode", value: false },
      ],
    });
    expect(hasScheduledTaskDraftChanges(initial, { ...initial, baseRef: "release" })).toBe(true);
    expect(hasScheduledTaskDraftChanges(initial, { ...initial, startFromOrigin: false })).toBe(
      true,
    );
    expect(
      hasScheduledTaskDraftChanges(initial, {
        ...initial,
        modelSelection: {
          ...initial.modelSelection!,
          options: [
            { id: "fastMode", value: false },
            { id: "effort", value: "high" },
          ],
        },
      }),
    ).toBe(false);
    expect(
      hasScheduledTaskDraftChanges(initial, {
        ...initial,
        modelSelection: {
          ...initial.modelSelection!,
          options: [
            { id: "effort", value: "low" },
            { id: "fastMode", value: false },
          ],
        },
      }),
    ).toBe(true);
  });
});

describe("scheduleFromDraft", () => {
  it("rejects an empty day selection rather than silently scheduling every day", () => {
    expect(scheduleFromDraft({ ...DEFAULT_SCHEDULE, weekdays: [] })).toBeNull();
  });

  it("accepts a selected local time and sorts weekdays", () => {
    expect(
      scheduleFromDraft({ ...DEFAULT_SCHEDULE, timeOfDay: "18:30", weekdays: [5, 1] }),
    ).toEqual({
      type: "fixed_time",
      timeOfDay: "18:30",
      weekdays: [1, 5],
    });
  });

  it("stores every day without a weekday restriction", () => {
    expect(scheduleFromDraft({ ...DEFAULT_SCHEDULE, weekdays: [1, 2, 3, 4, 5, 6, 0] })).toEqual({
      type: "fixed_time",
      timeOfDay: "09:00",
    });
  });

  it("does not add a missing run day when an existing schedule contains duplicates", () => {
    expect(scheduleFromDraft({ ...DEFAULT_SCHEDULE, weekdays: [1, 2, 3, 4, 5, 6, 6] })).toEqual({
      type: "fixed_time",
      timeOfDay: "09:00",
      weekdays: [1, 2, 3, 4, 5, 6],
    });
    expect(scheduleFromDraft({ ...DEFAULT_SCHEDULE, weekdays: [0, 1, 2, 3, 4, 5, 6, 6] })).toEqual({
      type: "fixed_time",
      timeOfDay: "09:00",
    });
  });

  it.each([-1, 7, 1.5, NaN])(
    "rejects invalid weekday %s instead of scheduling every day",
    (day) => {
      expect(
        scheduleFromDraft({ ...DEFAULT_SCHEDULE, weekdays: [0, 1, 2, 3, 4, 5, day] }),
      ).toBeNull();
    },
  );

  it("rejects malformed times and sub-minute intervals", () => {
    expect(scheduleFromDraft({ ...DEFAULT_SCHEDULE, timeOfDay: "25:00" })).toBeNull();
    expect(
      scheduleFromDraft({ ...DEFAULT_SCHEDULE, mode: "interval", intervalMinutes: "0" }),
    ).toBeNull();
    expect(
      scheduleFromDraft({ ...DEFAULT_SCHEDULE, mode: "interval", intervalMinutes: "15" }),
    ).toEqual({
      type: "interval",
      everyMs: 900_000,
    });
  });

  it.each([
    ["1.5", 90_000],
    ["1000001", 60_000_060_000],
    [String(60_001 / 60_000), 60_001],
    [String(65_000 / 60_000), 65_000],
    [String(123_456 / 60_000), 123_456],
  ])("preserves a valid %s minute interval when saving", (intervalMinutes, everyMs) => {
    expect(scheduleFromDraft({ ...DEFAULT_SCHEDULE, mode: "interval", intervalMinutes })).toEqual({
      type: "interval",
      everyMs,
    });
  });

  it.each(["NaN", "Infinity", "9007199254740991", "0.5"])(
    "rejects intervals that cannot be written as safe whole milliseconds: %s",
    (intervalMinutes) => {
      expect(
        scheduleFromDraft({ ...DEFAULT_SCHEDULE, mode: "interval", intervalMinutes }),
      ).toBeNull();
    },
  );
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

describe("editing scheduled task branch settings", () => {
  it("keeps an omitted origin flag on the local base branch", () => {
    const draft = editDraft(legacyTask);
    expect(draft.baseRef).toBe("release");
    expect(draft.startFromOrigin).toBe(false);
  });

  it.each([true, false])("preserves an explicit origin flag of %s", (startFromOrigin) => {
    const draft = editDraft({
      ...legacyTask,
      workspaceStrategy: { type: "worktree", baseRef: "release", startFromOrigin },
    });
    expect(draft.startFromOrigin).toBe(startFromOrigin);
  });
});

it("continues to default newly created tasks to origin", () => {
  expect(createDraft(null, null).startFromOrigin).toBe(true);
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
  const resolve = scheduledTaskDefaultModel;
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
          settings: {
            ...config.settings,
            providerInstances: {
              [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: false },
            },
          },
          providers: config.providers.map((provider) => ({ ...provider, enabled: false })),
        },
        null,
      ),
    ).toBeNull();
  });
});

it("round trips a one-shot instant and its persisted draft workspace intent", () => {
  const schedule = {
    type: "once" as const,
    runAt: "2027-01-15T14:30:00.000Z",
    prepareWorkspace: true,
  };
  const draft = scheduleDraftForTask({ schedule });
  expect(draft.mode).toBe("once");
  expect(scheduleFromDraft(draft)).toEqual(schedule);
  const initial = { ...createDraft(null, null), schedule: draft };
  expect(
    hasScheduledTaskDraftChanges(initial, {
      ...initial,
      schedule: { ...draft, onceAt: "2027-01-16T09:30" },
    }),
  ).toBe(true);
});

it("computes the default one-shot timestamp from the current time rather than module load time", () => {
  const later = Date.parse("2030-06-15T12:00:00.000Z");
  const clock = vi.spyOn(Date, "now").mockReturnValue(later);
  try {
    const expected = scheduledMessageLocalDateTime(later + 3_600_000);
    expect(createDraft(null, null).schedule.onceAt).toBe(expected);
    expect(
      scheduleDraftForTask({ schedule: { type: "fixed_time", timeOfDay: "09:00" } }).onceAt,
    ).toBe(expected);
  } finally {
    clock.mockRestore();
  }
});

describe("scheduledTaskInput", () => {
  const projectId = ProjectId.make("project");
  const instanceId = ProviderInstanceId.make("codex");
  const modelSelection = { instanceId, model: "model" };
  const ready = {
    ...createDraft(projectId, modelSelection),
    title: " Nightly ",
    prompt: "Check the build",
  };
  const now = { config: null, task: undefined, projects: [{ id: projectId }] };
  const problem = (draft: Parameters<typeof scheduledTaskInput>[0], current = now) => {
    const result = scheduledTaskInput(draft, current);
    return "problem" in result ? result.problem.title : null;
  };

  it("builds a new task from a complete draft and names what is missing otherwise", () => {
    expect(scheduledTaskInput(ready, now)).toMatchObject({
      input: {
        title: "Nightly",
        enabled: true,
        threadId: null,
        schedule: { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2, 3, 4, 5] },
        workspaceStrategy: { type: "worktree", baseRef: "main", startFromOrigin: true },
      },
    });
    expect(scheduledTaskInput({ ...ready, title: " " }, now)).toMatchObject({
      input: { title: "Check the build" },
    });
    expect(problem({ ...ready, prompt: " " })).toBe("Scheduled task is incomplete");
    expect(problem({ ...ready, workspace: "existing_worktree" })).toBe("Checkout path is required");
    expect(problem({ ...ready, schedule: { ...ready.schedule, weekdays: [] } })).toBe(
      "Invalid schedule",
    );
    expect(problem(ready, { ...now, projects: [] })).toBe("Project unavailable");
    expect(problem({ ...ready, schedule: { ...ready.schedule, mode: "once" } })).toBe(
      "Update required",
    );
    expect(
      problem({
        ...ready,
        schedule: { ...ready.schedule, mode: "webhook", maxDeliveryAgeMinutes: "0" },
      }),
    ).toBe("Invalid age limit");
  });

  it("sends the chat a draft writes in, and Auto only where the form offers it", () => {
    const threadId = ThreadId.make("thread");
    const sent = (draft: Parameters<typeof scheduledTaskInput>[0]) => {
      const result = scheduledTaskInput(draft, now);
      return "input" in result ? result.input : null;
    };
    expect(sent({ ...ready, threadId })?.threadId).toBe(threadId);
    expect(sent(ready)).not.toHaveProperty("autoModel");
    expect(sent({ ...ready, autoModel: true })?.autoModel).toBe(true);
    expect(sent({ ...ready, autoModel: false })?.autoModel).toBe(false);
    expect(hasScheduledTaskDraftChanges(ready, { ...ready, threadId })).toBe(true);
    expect(
      hasScheduledTaskDraftChanges({ ...ready, autoModel: false }, { ...ready, autoModel: true }),
    ).toBe(true);
  });

  it("keeps a Mac edit to the hours when the phone changes only the days", () => {
    const schedule = {
      type: "interval",
      everyMs: 60_000,
      weekdays: [2],
      hours: "08:00-17:00",
    } as const;
    const draft = editDraft({ ...legacyTask, schedule, editMark: "original" });
    const task = {
      ...legacyTask,
      schedule: { ...schedule, hours: "09:00-12:00" },
      editMark: "hours",
    };
    const edited = { ...draft, schedule: { ...draft.schedule, intervalDays: [3] } };
    const result = scheduledTaskInput(edited, {
      ...now,
      task,
      config: { scheduledTaskIntervalLimits: true },
    });
    expect("input" in result && result.input.schedule).toEqual({
      type: "interval",
      everyMs: 60_000,
      weekdays: [3],
    });
    expect(result).toMatchObject({ input: { expectedEditMark: "hours" } });
  });

  it("keeps a changed signature and a rotated URL while editing the age limit", () => {
    const original = {
      ...legacyTask,
      editMark: "opened",
      schedule: { type: "webhook", signature: null },
      webhook: { path: "/old", url: null, hasSecret: false },
    } as const;
    const draft = editDraft(original);
    const signature = { header: "x-signature", encoding: "hex", prefix: "" } as const;
    const task = {
      ...original,
      editMark: "rotated",
      schedule: { ...original.schedule, signature },
      webhook: { path: "/new", url: null, hasSecret: true },
    };
    const result = scheduledTaskInput(
      {
        ...draft,
        schedule: { ...draft.schedule, maxDeliveryAgeMinutes: "25" },
      },
      { ...now, task },
    );
    expect(result).toMatchObject({
      input: {
        expectedEditMark: "rotated",
        schedule: { type: "webhook", signature, maxDeliveryAgeMinutes: 25 },
      },
    });
  });

  it("allows editing a signed webhook when the server omits webhook URL metadata", () => {
    const signature = {
      header: "x-hub-signature-256",
      encoding: "hex",
      prefix: "sha256=",
    } as const;
    const signed = {
      ...legacyTask,
      editMark: "signed-remote",
      schedule: { type: "webhook", signature },
      webhook: undefined,
    } as const;
    const draft = editDraft(signed);
    const result = scheduledTaskInput(
      { ...draft, prompt: "Updated prompt" },
      { ...now, task: signed },
    );
    expect(result).toMatchObject({
      input: {
        expectedEditMark: "signed-remote",
        prompt: "Updated prompt",
        schedule: { type: "webhook", signature, maxDeliveryAgeMinutes: null },
      },
    });
  });

  it("merges a pause, model and interval with a local rename and identical prompt edits", () => {
    const draft = editDraft({ ...legacyTask, editMark: "opened" });
    const task = {
      ...legacyTask,
      editMark: "paused",
      enabled: false,
      prompt: "Same",
      modelSelection,
      accountPinned: true,
      interactionMode: "plan",
      schedule: { type: "interval", everyMs: 120_000 },
    } as const;
    const result = scheduledTaskInput(
      { ...draft, title: "My name", prompt: "Same" },
      { ...now, task },
    );
    expect(result).toMatchObject({
      input: {
        expectedEditMark: "paused",
        title: "My name",
        prompt: "Same",
        enabled: false,
        modelSelection,
        accountPinned: true,
        interactionMode: "plan",
        schedule: task.schedule,
      },
    });
  });

  it("keeps the exact instant of a one-time message moved elsewhere", () => {
    const draft = editDraft({ ...legacyTask, editMark: "opened" });
    const task = {
      ...legacyTask,
      editMark: "once",
      schedule: { type: "once", runAt: "2037-01-02T12:34:56.789Z" },
    } as const;
    const result = scheduledTaskInput(
      { ...draft, title: "Mine" },
      { ...now, task, config: { scheduledMessages: true } },
    );
    expect(result).toMatchObject({
      input: { title: "Mine", expectedEditMark: "once", schedule: task.schedule },
    });
  });

  it("keeps the branch chosen elsewhere when only the origin switch changed here", () => {
    const draft = editDraft({ ...legacyTask, editMark: "opened" });
    const task = {
      ...legacyTask,
      editMark: "branch",
      workspaceStrategy: { type: "worktree", baseRef: "stable" },
    } as const;
    expect(scheduledTaskInput({ ...draft, startFromOrigin: true }, { ...now, task })).toMatchObject(
      {
        input: {
          expectedEditMark: "branch",
          workspaceStrategy: { baseRef: "stable", startFromOrigin: true },
        },
      },
    );
  });

  it("warns about conflicting weekdays and accepts a local edit that matches the other one", () => {
    const draft = editDraft({ ...legacyTask, editMark: "opened" });
    const task = {
      ...legacyTask,
      editMark: "days",
      schedule: { type: "interval", everyMs: 60_000, weekdays: [2, 3] },
    } as const;
    const save = (intervalDays: number[]) =>
      scheduledTaskInput(
        {
          ...draft,
          schedule: { ...draft.schedule, intervalDays },
        },
        { ...now, task, config: { scheduledTaskIntervalLimits: true } },
      );
    expect(save([4])).toMatchObject({ problem: { message: expect.stringMatching(/days/i) } });
    expect(save([3, 2])).toMatchObject({ input: { expectedEditMark: "days" } });
  });

  it.each([
    { type: "interval", everyMs: 60_000 },
    { type: "fixed_time", timeOfDay: "09:00" },
  ] as const)("omits switched-off options on older computers for $type", (schedule) => {
    const task = { ...legacyTask, schedule };
    const draft = editDraft(task);
    const edited = {
      ...draft,
      schedule: { ...draft.schedule, limitHours: false, runMissed: false },
    };
    const result = scheduledTaskInput(edited, { ...now, task, config: {} });
    expect("input" in result && result.input.schedule).toStrictEqual(schedule);
  });

  it("omits cleared interval limits only on older computers", () => {
    const task = {
      ...legacyTask,
      schedule: {
        type: "interval" as const,
        everyMs: 60_000,
        hours: "09:00-17:00",
        weekdays: [1],
      },
    };
    const draft = editDraft(task);
    const schedule = { ...draft.schedule, intervalDays: [0, 1, 2, 3, 4, 5, 6], limitHours: false };
    const send = (scheduledTaskIntervalLimits: boolean) => {
      const result = scheduledTaskInput(
        { ...draft, schedule },
        { ...now, task, config: { scheduledTaskIntervalLimits } },
      );
      return "input" in result && result.input.schedule;
    };
    expect(send(false)).toStrictEqual({ type: "interval", everyMs: 60_000 });
    expect(send(true)).toStrictEqual({
      type: "interval",
      everyMs: 60_000,
      hours: null,
      weekdays: [],
    });
  });

  it("points to missing days even with an hours limit", () => {
    const schedule = {
      ...ready.schedule,
      mode: "interval" as const,
      limitHours: true,
      intervalDays: [],
    };
    expect(scheduledTaskInput({ ...ready, schedule }, now)).toEqual({
      problem: { title: "Invalid schedule", message: "Choose at least one day." },
    });
  });

  it("does not send a limited draft to a computer too old to honor it", () => {
    const limited = scheduleDraftForTask({
      schedule: { type: "interval", everyMs: 60_000, weekdays: [2] },
    });
    expect(problem({ ...ready, schedule: limited })).toBe("Update required");
    const catchUp = { ...ready.schedule, runMissed: true };
    expect(problem({ ...ready, schedule: catchUp })).toBe("Update required");
  });

  it("leaves a task paused that was paused elsewhere while it was edited", () => {
    const task = { ...legacyTask, id: ScheduledTaskId.make("task"), enabled: true };
    const saved = (draft: { enabled: boolean; enabledChosen?: boolean }, live: boolean) => {
      const result = scheduledTaskInput(
        { ...ready, task, ...draft },
        { ...now, task: { ...task, enabled: live } },
      );
      return "input" in result ? result.input.enabled : result;
    };
    expect(saved({ enabled: true }, false)).toBe(false);
    expect(saved({ enabled: true }, true)).toBe(true);
    // Switched in the form, that choice counts.
    expect(saved({ enabled: true, enabledChosen: true }, false)).toBe(true);
    expect(saved({ enabled: false, enabledChosen: true }, true)).toBe(false);
  });

  it("keeps an edited task's account pin only while it stays on that account", () => {
    const task = {
      id: ScheduledTaskId.make("task"),
      title: "Nightly",
      prompt: "Check the build",
      projectId,
      modelSelection,
      accountPinned: true,
      schedule: { type: "interval", everyMs: 60_000 },
      workspaceStrategy: { type: "root" },
      enabled: true,
      runtimeMode: "full-access",
      interactionMode: "plan",
      threadId: null,
      creationSource: "web",
    } as unknown as ScheduledTask;
    const draft = editDraft(task);
    expect(scheduledTaskInput(draft, now)).toMatchObject({
      input: { id: "task", accountPinned: true, interactionMode: "plan", creationSource: "web" },
    });
    const other = { instanceId: ProviderInstanceId.make("codex-2"), model: "model" };
    const moved = scheduledTaskInput({ ...draft, modelSelection: other }, now);
    expect("input" in moved && moved.input.accountPinned).toBeUndefined();
  });

  it("saves a permission mode supported by the selected program after changing models", () => {
    const museId = ProviderInstanceId.make("muse");
    const restrictedConfig = {
      scheduledMessages: true,
      scheduledTaskCatchUp: true,
      scheduledTaskIntervalLimits: true,
      providers: [
        {
          instanceId: museId,
          driver: ProviderDriverKind.make("muse"),
          supportedRuntimeModes: ["approval-required", "full-access"] as const,
          models: [{ slug: "muse-1", name: "Muse 1", isCustom: false, capabilities: null }],
        },
      ],
    } as unknown as ServerConfig;
    const result = scheduledTaskInput(
      {
        ...ready,
        modelSelection: { instanceId: museId, model: "muse-1" },
        runtimeMode: "auto",
      },
      { ...now, config: restrictedConfig },
    );
    expect("input" in result && result.input.runtimeMode).toBe("approval-required");
  });
});

it("reads a typed time in either clock and rejects what is not one", () => {
  const read = ["9", "9:30 pm", "12 AM", "12pm", "21:05", "13 pm", "24:00", "9:75", "soon"];
  expect(read.map(parseTimeOfDay)).toEqual([
    "09:00",
    "21:30",
    "00:00",
    "12:00",
    "21:05",
    null,
    null,
    null,
    null,
  ]);
});

it("keeps the next hour as the one-time default when clocks go back", () => {
  vi.stubEnv("TZ", "America/New_York");
  vi.useFakeTimers({ now: Date.parse("2027-11-07T05:30:20Z"), toFake: ["Date"] });
  try {
    expect(scheduleFromDraft({ ...createDraft(null, null).schedule, mode: "once" })).toEqual({
      type: "once",
      runAt: "2027-11-07T06:30:00.000Z",
    });
  } finally {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  }
});
