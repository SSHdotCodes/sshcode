// @vitest-environment jsdom
import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ScheduledTask,
} from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentRpcUnavailableError } from "@t3tools/client-runtime/rpc";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const h = vi.hoisted(() => ({
  tasks: [] as ReadonlyArray<unknown>,
  providers: null as ReadonlyArray<unknown> | null,
  pickModel: null as
    | ((
        instanceId: ProviderInstanceId,
        model: string,
        options?: unknown,
        accountPick?: boolean,
      ) => void)
    | null,
  sameName: false,
  readers: new Set<() => void>(),
  save: vi.fn(),
  rotate: vi.fn(),
  confirm: vi.fn<() => Promise<boolean>>(),
  computer: {
    environmentId: "local",
    label: "Mac",
    connection: { phase: "connected" },
    serverConfig: {
      scheduledTaskCatchUp: true,
      scheduledTaskIntervalLimits: true,
      environment: { platform: { os: "darwin" }, capabilities: {} },
    },
  },
}));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useNavigate: () => vi.fn(),
  useLocation: () => "",
}));
vi.mock("@effect/atom-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@effect/atom-react")>()),
  useAtomValue: (atom: unknown) => (atom === "providers" ? (h.providers ?? [provider]) : true),
}));
vi.mock("../../state/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/server")>();
  return {
    ...actual,
    serverEnvironment: { ...actual.serverEnvironment, providersValueAtom: () => "providers" },
  };
});
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => {
    const tasks = useSyncExternalStore(
      (reader) => {
        h.readers.add(reader);
        return () => h.readers.delete(reader);
      },
      () => h.tasks,
    );
    return { data: { tasks }, error: null, refresh: vi.fn() };
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (_command: unknown, options?: { label?: string }) =>
    options?.label === "scheduled task upsert"
      ? h.save
      : options?.label === "scheduled task rotate webhook token"
        ? h.rotate
        : vi.fn(),
}));
vi.mock("../../state/entities", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/entities")>()),
  useProjects: () => [
    { id: "project", environmentId: "local", title: "App", workspaceRoot: "/work/release" },
    ...(h.sameName
      ? [{ id: "copy", environmentId: "local", title: "App", workspaceRoot: "/work/preview" }]
      : []),
    { id: "other", environmentId: "local", title: "Other" },
  ],
  useThreadShell: (ref: { threadId: string } | null) =>
    ref?.threadId === "bound"
      ? { id: "bound", projectId: "project", title: "Release prep", archivedAt: null }
      : null,
}));
vi.mock("../../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/environments")>()),
  usePrimaryEnvironment: () => null,
  useEnvironment: () => h.computer,
  useEnvironments: () => ({ isReady: true, error: null, refresh: vi.fn() }),
}));
vi.mock("../../hooks/useSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../hooks/useSettings")>()),
  useEnvironmentSettings: () => ({
    ...DEFAULT_UNIFIED_SETTINGS,
    providerInstances: {
      ...DEFAULT_UNIFIED_SETTINGS.providerInstances,
      pi: {
        driver: "pi",
        label: "Pi",
        enabled: true,
        config: {},
      },
      "acp-limited": {
        driver: "acpRegistry",
        label: "ACP Limited",
        enabled: true,
        config: {},
      },
    },
  }),
  usePrimarySettings: () => "locale",
  usePrimarySettingsAvailable: () => true,
}));
vi.mock("~/state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/session")>()),
  readEnvironmentScope: () => true,
}));
vi.mock("../../confirmDialog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../confirmDialog")>()),
  requestConfirmDialog: h.confirm,
}));
vi.mock("../WorktreeBaseBranchPicker", () => ({ WorktreeBaseBranchPicker: () => null }));
vi.mock("../chat/ProviderModelPicker", () => ({
  ProviderModelPicker: (props: {
    onInstanceModelChange: (
      instanceId: ProviderInstanceId,
      model: string,
      options?: unknown,
      accountPick?: boolean,
    ) => void;
  }) => {
    h.pickModel = props.onInstanceModelChange;
    return null;
  },
}));
vi.mock("./SettingsScopeContext", () => ({
  useOptionalSettingsScope: () => null,
  useSettingsScope: () => ({
    scope: { kind: "all", environmentIds: ["local"] },
    environments: [h.computer],
    connectedEnvironments: [h.computer],
    environment: h.computer,
  }),
}));

import { ScheduledTasksSettings } from "./ScheduledTasksSettings";

const provider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: [{ slug: "gpt-6", name: "GPT 6", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
};
const task = {
  id: "task",
  title: "Nightly check",
  prompt: "say hi",
  enabled: true,
  schedule: { type: "fixed_time", timeOfDay: "09:00" },
  projectId: ProjectId.make("project"),
  threadId: null,
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6" },
  runtimeMode: "full-access",
  interactionMode: "default",
  nextRunAt: null,
  lastRunAt: null,
  lastRunStatus: null,
  lastRunError: null,
} as unknown as ScheduledTask;

let root: Root;
const serverHas = (tasks: ReadonlyArray<ScheduledTask>) =>
  act(async () => {
    h.tasks = tasks;
    for (const read of h.readers) read();
  });
const enabled = () =>
  document.querySelector<HTMLElement>(
    '[role="switch"][aria-describedby="scheduled-task-enabled-description"]',
  )!;
const saveTask = () =>
  act(async () =>
    [...document.querySelectorAll("button")]
      .find((button) => button.textContent === "Save task")!
      .click(),
  );

const write = (id: string, text: string) =>
  act(async () => {
    const field = document.getElementById(id) as HTMLInputElement | HTMLTextAreaElement;
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Element.prototype.getAnimations = () => [];
  h.save.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  h.confirm.mockReset().mockResolvedValue(true);
  h.tasks = [task];
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root.render(
      <ScheduledTasksSettings environmentId={EnvironmentId.make("local")} taskId={task.id} />,
    ),
  );
});
afterEach(async () => {
  h.sameName = false;
  h.providers = null;
  h.pickModel = null;
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it("identifies the selected folder for a task when project names repeat", async () => {
  h.sameName = true;
  await serverHas([{ ...task }]);
  expect(document.getElementById("scheduled-task-project")?.textContent).toBe("App · release");
  await saveTask();
  expect(h.save.mock.lastCall?.[0].input.projectId).toBe("project");
});

const dismiss = () =>
  act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click());

it("keeps unsaved edits when a dismissal is cancelled", async () => {
  await write("scheduled-task-prompt", "Check incoming orders");
  h.confirm.mockResolvedValueOnce(false);
  await dismiss();
  expect(document.querySelector<HTMLTextAreaElement>("#scheduled-task-prompt")?.value).toBe(
    "Check incoming orders",
  );
  await dismiss();
  expect(document.querySelector("#scheduled-task-prompt")).toBeNull();
  expect(h.save).not.toHaveBeenCalled();
});

it("closes without a discard question after only another window made changes", async () => {
  await serverHas([{ ...task, title: "Updated elsewhere", enabled: false }]);
  await dismiss();
  expect(document.querySelector("#scheduled-task-prompt")).toBeNull();
  expect(h.confirm).not.toHaveBeenCalled();
});

it("does not start a task again that was paused elsewhere while it was edited", async () => {
  expect(enabled().getAttribute("aria-checked")).toBe("true");
  await serverHas([{ ...task, enabled: false, editMark: "after-pause" }]);
  expect(enabled().getAttribute("aria-checked")).toBe("false");
  await saveTask();
  expect(h.save.mock.lastCall?.[0].input).toMatchObject({
    id: "task",
    enabled: false,
    expectedEditMark: "after-pause",
  });
});

it("keeps the choice made in the dialog", async () => {
  await act(async () => enabled().click());
  await serverHas([{ ...task, title: "Renamed elsewhere" }]);
  expect(enabled().getAttribute("aria-checked")).toBe("false");
  await saveTask();
  expect(h.save.mock.lastCall?.[0].input).toMatchObject({ id: "task", enabled: false });
});

it("says which permissions a task runs with and lets you change them", async () => {
  const permissions = () => document.getElementById("scheduled-task-permissions")!;
  expect(permissions().textContent).toBe("Full access");
  await act(async () => permissions().click());
  await act(async () =>
    [...document.querySelectorAll<HTMLElement>('[role="option"]')]
      .find((option) => option.textContent?.startsWith("Supervised"))!
      .click(),
  );
  expect(permissions().textContent).toBe("Supervised");
  await saveTask();
  expect(h.save.mock.lastCall?.[0].input).toMatchObject({ runtimeMode: "approval-required" });
});

it("updates permissions to a mode the selected program supports and saves what is shown", async () => {
  const restricted = {
    ...provider,
    instanceId: ProviderInstanceId.make("pi"),
    driver: ProviderDriverKind.make("pi"),
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"] as const,
    models: [{ slug: "pi-1", name: "Pi 1", isCustom: false, capabilities: null }],
  };
  const acpRestricted = {
    ...provider,
    instanceId: ProviderInstanceId.make("acp-limited"),
    driver: ProviderDriverKind.make("acpRegistry"),
    models: [
      {
        slug: "acp-model",
        name: "ACP Model",
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id: "mode",
              label: "Mode",
              type: "select",
              acpCategory: "mode",
              options: [
                { id: "default", label: "Default" },
                { id: "bypassPermissions", label: "Full access" },
              ],
            },
          ],
        },
      },
    ],
  };
  h.providers = [provider, restricted, acpRestricted];
  await serverHas([{ ...task, runtimeMode: "auto" }]);
  const permissions = () => document.getElementById("scheduled-task-permissions")!;
  expect(permissions().textContent).toBe("Auto");

  // Switching to a program that does not offer Auto falls back to Supervised (never escalating).
  await act(async () => h.pickModel!(restricted.instanceId, "pi-1"));
  expect(permissions().textContent).toBe("Supervised");
  await act(async () => permissions().click());
  const optionLabels = [...document.querySelectorAll<HTMLElement>('[role="option"]')].map((node) =>
    node.textContent?.trim(),
  );
  expect(
    optionLabels.some((label) => label?.startsWith("Auto") && !label.startsWith("Auto-accept")),
  ).toBe(false);
  await act(async () => permissions().click());

  // Switching to an ACP model whose approval modes omit Auto also shows and saves Supervised.
  await act(async () => h.pickModel!(acpRestricted.instanceId, "acp-model"));
  expect(permissions().textContent).toBe("Supervised");
  await saveTask();
  expect(h.save.mock.lastCall?.[0].input).toMatchObject({
    modelSelection: { instanceId: "acp-limited", model: "acp-model" },
    runtimeMode: "approval-required",
  });
});

it("keeps a new prompt and schedule from another window while renaming a task", async () => {
  await write("scheduled-task-title", "New name");
  const schedule = { type: "interval" as const, everyMs: 900_000, hours: "08:00-11:00" };
  await serverHas([{ ...task, prompt: "New prompt", schedule }]);
  expect(document.querySelector<HTMLTextAreaElement>("#scheduled-task-prompt")?.value).toBe(
    "New prompt",
  );
  await saveTask();
  expect(h.save.mock.lastCall?.[0].input).toMatchObject({
    title: "New name",
    prompt: "New prompt",
    schedule,
  });
});

it("does not overwrite a different edit of the same prompt", async () => {
  await write("scheduled-task-prompt", "Here");
  await serverHas([{ ...task, prompt: "Elsewhere" }]);
  await saveTask();
  expect(h.save).not.toHaveBeenCalled();
  expect(document.querySelector<HTMLTextAreaElement>("#scheduled-task-prompt")?.value).toBe("Here");
  expect(document.body.textContent).toContain("changed elsewhere");
});

it("does not silently combine a new time with different days from another window", async () => {
  await write("scheduled-task-time", "12:30");
  await serverHas([
    { ...task, schedule: { type: "fixed_time", timeOfDay: "09:00", weekdays: [1] } },
  ]);
  await saveTask();
  expect(h.save).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain("changed elsewhere");
});

it("keeps the local time after a run updates the task in the background", async () => {
  await write("scheduled-task-time", "12:30");
  await serverHas([{ ...task, runCount: 1, title: "Renamed elsewhere" }]);
  await saveTask();
  expect(h.save.mock.lastCall?.[0].input).toMatchObject({
    title: "Renamed elsewhere",
    schedule: { timeOfDay: "12:30" },
  });
});

it("keeps the webhook template out of timed tasks, including after reopening a draft", async () => {
  const prompt = () => document.querySelector<HTMLTextAreaElement>("#scheduled-task-prompt")!.value;
  await dismiss();
  await press("New task");
  await write("scheduled-task-title", "Daily check");
  await press("On webhook");
  expect(prompt()).toContain("{{body}}");
  await press("At a time");
  expect(prompt()).toBe("");
  await press("On webhook");
  await dismiss();
  await press("New task");
  expect(document.querySelector<HTMLInputElement>("#scheduled-task-title")!.value).toBe(
    "Daily check",
  );
  expect(prompt()).toBe("");
  await press("On webhook");
  await write("scheduled-task-prompt", "Check the delivery");
  await press("Every interval");
  expect(prompt()).toBe("Check the delivery");
  await press("Cancel");
});

it("saves the suggested webhook prompt unless the user clears it", async () => {
  await write("scheduled-task-prompt", "");
  await press("On webhook");
  await write("scheduled-task-prompt", "");
  await saveTask();
  expect(h.save).not.toHaveBeenCalled();
  await press("At a time");
  await press("On webhook");
  await saveTask();
  expect(h.save.mock.lastCall?.[0].input.prompt).toContain("{{body}}");
});

it("creates one task when Create task is pressed again after a lost answer", async () => {
  const environmentId = EnvironmentId.make("local");
  await act(async () => root.render(null));
  await act(async () => root.render(<ScheduledTasksSettings environmentId={environmentId} />));
  const press = (label: string) =>
    act(async () =>
      [...document.querySelectorAll("button")]
        .find((button) => button.textContent?.trim() === label)!
        .click(),
    );
  h.save.mockResolvedValueOnce(
    AsyncResult.failure(
      Cause.fail(new EnvironmentRpcUnavailableError({ environmentId, message: "No answer." })),
    ),
  );
  await press("New task");
  await write("scheduled-task-title", "Check the build");
  await write("scheduled-task-prompt", "Look at last night's build");
  await press("Create task");
  await press("Create task");
  const ids = h.save.mock.calls.map(([call]) => call.input.commandId);
  expect(ids).toHaveLength(2);
  expect(ids[0]).toBeTruthy();
  expect(ids[1]).toBe(ids[0]);
});

it("previews the unsaved schedule on the selected computer's clock and follows a pause", async () => {
  const preview = () => document.querySelector('[data-slot="dialog-description"]')?.textContent;
  expect(preview()).toContain("Daily at");
  expect(preview()).toContain("Local time on Mac");
  await write("scheduled-task-time", "");
  expect(preview()).not.toContain("Daily at");
  await write("scheduled-task-time", "12:37");
  expect(preview()).toContain("12:37");
  await act(async () => enabled().click());
  expect(preview()).toContain("Paused");
  expect(h.save).not.toHaveBeenCalled();
});

it("offers one late run for fixed times, off until chosen", async () => {
  const control = document.querySelector<HTMLInputElement>("#scheduled-task-run-missed")!;
  expect(control.checked).toBe(false);
  await act(async () =>
    document.querySelector<HTMLLabelElement>('label[for="scheduled-task-run-missed"]')!.click(),
  );
  await saveTask();
  expect(h.save.mock.lastCall?.[0].input.schedule).toMatchObject({
    type: "fixed_time",
    runMissed: true,
  });
});

it("limits an interval to weekdays and hours without changing the fixed-time days", async () => {
  const mode = (name: string) =>
    act(async () =>
      [...document.querySelectorAll("button")].find((b) => b.textContent === name)!.click(),
    );
  await mode("Every interval");
  const day = (name: string) =>
    document.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!;
  expect(day("Sat").getAttribute("aria-pressed")).toBe("true");
  await act(async () => {
    day("Sat").click();
  });
  await act(async () => {
    day("Sun").click();
  });
  await act(async () =>
    document.querySelector<HTMLLabelElement>('label[for="scheduled-task-limit-hours"]')!.click(),
  );
  await mode("At a time");
  expect(day("Sat").getAttribute("aria-pressed")).toBe("true");
  await mode("Every interval");
  await saveTask();
  expect(h.save.mock.lastCall?.[0].input.schedule).toEqual({
    type: "interval",
    everyMs: 900_000,
    weekdays: [1, 2, 3, 4, 5],
    hours: "09:00-17:00",
  });
});

it("refuses equal times and lets a limited interval run all day again", async () => {
  await act(async () => root.render(null));
  h.tasks = [
    {
      ...task,
      schedule: {
        type: "interval",
        everyMs: 900_000,
        weekdays: [1, 2, 3, 4, 5, 6],
        hours: "09:00-17:00",
      },
    },
  ];
  await act(async () =>
    root.render(
      <ScheduledTasksSettings environmentId={EnvironmentId.make("local")} taskId={task.id} />,
    ),
  );
  const end = document.querySelector<HTMLInputElement>("#scheduled-task-intervalEnd")!;
  expect(end.value).toBe("17:00");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(end, "09:00");
    end.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await saveTask();
  expect(h.save).not.toHaveBeenCalled();
  await act(async () =>
    document.querySelector<HTMLLabelElement>('label[for="scheduled-task-limit-hours"]')!.click(),
  );
  await act(async () =>
    document.querySelector<HTMLButtonElement>('button[aria-label="Sun"]')!.click(),
  );
  await saveTask();
  expect(h.save.mock.lastCall?.[0].input.schedule).toEqual({
    type: "interval",
    everyMs: 900_000,
    weekdays: [],
    hours: null,
  });
});

it("omits cleared interval limits after reconnecting to an older computer", async () => {
  await act(async () =>
    [...document.querySelectorAll("button")]
      .find((b) => b.textContent === "Every interval")!
      .click(),
  );
  const toggleHours = () =>
    act(async () =>
      document.querySelector<HTMLLabelElement>('label[for="scheduled-task-limit-hours"]')!.click(),
    );
  await toggleHours();
  h.computer.serverConfig.scheduledTaskIntervalLimits = false;
  try {
    await serverHas([{ ...task }]);
    await saveTask();
    expect(h.save).not.toHaveBeenCalled();
    await toggleHours();
    await saveTask();
    expect(h.save.mock.lastCall?.[0].input.schedule).toStrictEqual({
      type: "interval",
      everyMs: 900_000,
    });
  } finally {
    h.computer.serverConfig.scheduledTaskIntervalLimits = true;
  }
});

it("keeps catch-up visible and blocks saving until it is cleared on an older computer", async () => {
  const toggle = () =>
    act(async () =>
      document.querySelector<HTMLLabelElement>('label[for="scheduled-task-run-missed"]')!.click(),
    );
  await toggle();
  h.computer.serverConfig.scheduledTaskCatchUp = false;
  try {
    await serverHas([{ ...task }]);
    await saveTask();
    expect(h.save).not.toHaveBeenCalled();
    expect(document.querySelector<HTMLInputElement>("#scheduled-task-run-missed")?.checked).toBe(
      true,
    );
    await toggle();
    await saveTask();
    expect(h.save).toHaveBeenCalledOnce();
    expect(h.save.mock.lastCall?.[0].input.schedule).not.toHaveProperty("runMissed");
  } finally {
    h.computer.serverConfig.scheduledTaskCatchUp = true;
  }
});

it("uses the chat's project when editing a routine saved against a different project", async () => {
  await serverHas([
    { ...task, threadId: ThreadId.make("bound"), projectId: ProjectId.make("other") },
  ]);
  const project = document.getElementById("scheduled-task-project")!;
  expect(project.textContent).toBe("App");
  await act(async () => project.click());
  expect(document.querySelector('[role="option"]')).toBeNull();
  await write("scheduled-task-title", "Morning");
  await saveTask();
  expect(h.save.mock.lastCall?.[0].input).toMatchObject({
    title: "Morning",
    threadId: "bound",
    projectId: "project",
  });
});

it("names the target chat and hides ignored workspace and model fields for chat-bound tasks", async () => {
  await serverHas([
    {
      ...task,
      threadId: ThreadId.make("bound"),
      workspaceStrategy: { type: "existing_worktree", worktreePath: "" },
    },
  ]);
  expect(document.body.textContent).toContain("Release prep");
  expect(document.getElementById("scheduled-task-workspace")).toBeNull();
  expect(document.getElementById("scheduled-task-checkout")).toBeNull();
  // The chat has its own.
  expect(document.getElementById("scheduled-task-permissions")).toBeNull();
  expect(
    [...document.querySelectorAll("label")].some((label) => label.textContent === "Model"),
  ).toBe(false);
  await write("scheduled-task-prompt", "Check deployment status");
  await saveTask();
  expect(h.save).toHaveBeenCalledOnce();
  expect(h.save.mock.lastCall?.[0].input).toMatchObject({
    threadId: "bound",
    prompt: "Check deployment status",
  });
});

async function editWebhook(signature: object | null) {
  const webhookTask = {
    ...task,
    editMark: "mark-before",
    schedule: { type: "webhook", signature, maxDeliveryAgeMinutes: null },
    webhook: { url: null, path: "/api/webhooks/token-1", hasSecret: signature !== null },
  } as unknown as ScheduledTask;
  await act(async () => root.render(null));
  h.tasks = [webhookTask];
  await act(async () =>
    root.render(
      <ScheduledTasksSettings environmentId={EnvironmentId.make("local")} taskId={task.id} />,
    ),
  );
  return webhookTask;
}
const editSignedWebhook = () =>
  editWebhook({ header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=" });
const press = (text: string) =>
  act(async () =>
    [...document.querySelectorAll("button")].find((button) => button.textContent === text)!.click(),
  );
const toggleSignature = () =>
  act(async () => document.getElementById("scheduled-task-signature")!.click());

async function duplicate() {
  await act(async () =>
    document.querySelector<HTMLElement>('[aria-label="Actions for Nightly check"]')!.click(),
  );
  await act(async () =>
    [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      .find((item) => item.textContent === "Duplicate")!
      .click(),
  );
}

it("duplicates into an independent paused draft for the same chat", async () => {
  await serverHas([{ ...task, threadId: ThreadId.make("bound") }]);
  await dismiss();
  await duplicate();
  expect(h.save).not.toHaveBeenCalled();
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Release prep");
  expect(enabled().getAttribute("aria-checked")).toBe("false");
  await serverHas([{ ...task, prompt: "Edited elsewhere" }]);
  await write("scheduled-task-title", "Weekly check");
  await press("Create task");
  expect(h.save).toHaveBeenCalledOnce();
  const { environmentId, input } = h.save.mock.lastCall![0];
  expect(environmentId).toBe("local");
  expect(input).toMatchObject({
    title: "Weekly check",
    prompt: task.prompt,
    enabled: false,
    projectId: "project",
    threadId: "bound",
    schedule: task.schedule,
  });
  expect(input).not.toHaveProperty("id");
  expect(input).not.toHaveProperty("expectedEditMark");
});

it("requires a fresh secret for a duplicate without showing or reusing the original URL", async () => {
  await editSignedWebhook();
  await dismiss();
  await duplicate();
  expect(document.querySelector('[aria-label="Webhook URL"]')).toBeNull();
  expect(document.getElementById("scheduled-task-project")?.textContent).toBe("App");
  await press("Create task");
  expect(h.save).not.toHaveBeenCalled();
  await write("scheduled-task-signature-secret", "new-example");
  await press("Create task");
  const { input } = h.save.mock.lastCall![0];
  expect(input).toMatchObject({
    title: "Copy of Nightly check",
    enabled: false,
    schedule: { type: "webhook", signature: { secret: "new-example", encoding: "hex" } },
  });
  expect(input).not.toHaveProperty("id");
  expect(JSON.stringify(input)).not.toContain("token-1");
});

it("keeps a separate unfinished new task when a duplicate is dismissed", async () => {
  await dismiss();
  await press("New task");
  await write("scheduled-task-title", "Unfinished");
  await dismiss();
  await duplicate();
  await write("scheduled-task-title", "Unsaved copy");
  await dismiss();
  expect(h.confirm).toHaveBeenCalledOnce();
  await press("New task");
  expect(document.querySelector<HTMLInputElement>("#scheduled-task-title")?.value).toBe(
    "Unfinished",
  );
  await press("Cancel");
  expect(h.save).not.toHaveBeenCalled();
});

it.each([task.title, "Renamed elsewhere"])(
  "flags a conflict when another window changes the webhook signing secret and saves as %s",
  async (title) => {
    const webhookTask = await editSignedWebhook();
    await write("scheduled-task-signature-secret", "window-one-secret");
    // The edit mark is the only sign of the replacement, even when the name changed too.
    await serverHas([{ ...webhookTask, title, editMark: "mark-after-window-two-secret" }]);
    await saveTask();
    expect(h.save).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("changed elsewhere");
  },
);

it.each(["with a first secret", "with a secret taken back again"])(
  "takes another window's rename while an unsigned webhook is edited %s",
  async (edit) => {
    const webhookTask = await editWebhook(null);
    await toggleSignature();
    await write("scheduled-task-signature-secret", "first-secret");
    if (edit === "with a secret taken back again") await toggleSignature();
    await serverHas([{ ...webhookTask, title: "Renamed elsewhere", editMark: "after-rename" }]);
    expect(document.body.textContent).not.toContain("changed elsewhere");
    await saveTask();
    expect(h.save.mock.lastCall?.[0].input).toMatchObject({
      title: "Renamed elsewhere",
      expectedEditMark: "after-rename",
    });
  },
);

it("keeps a signing secret conflict when the webhook URL is rotated meanwhile", async () => {
  const webhookTask = await editSignedWebhook();
  await write("scheduled-task-signature-secret", "window-one-secret");
  const rotate = async (to: string) => {
    const after = { ...webhookTask, editMark: to };
    h.rotate.mockResolvedValueOnce(AsyncResult.success({ task: after }));
    await press("Rotate");
    await serverHas([after]);
  };
  // Its own new URL is no conflict.
  await rotate("after-own-rotate");
  expect(document.body.textContent).not.toContain("changed elsewhere");
  await serverHas([{ ...webhookTask, editMark: "window-two-secret" }]);
  await rotate("after-second-rotate");
  expect(document.body.textContent).toContain("changed elsewhere");
  await saveTask();
  expect(h.save).not.toHaveBeenCalled();
});

it("keeps a local prompt when another window changes a webhook's name and signing secret", async () => {
  const webhookTask = await editSignedWebhook();
  await write("scheduled-task-prompt", "New prompt");
  await serverHas([{ ...webhookTask, title: "Renamed elsewhere", editMark: "new-mark" }]);
  await saveTask();
  const input = h.save.mock.lastCall?.[0].input;
  expect(input).toMatchObject({
    title: "Renamed elsewhere",
    prompt: "New prompt",
    expectedEditMark: "new-mark",
  });
  expect(input.schedule.signature).not.toHaveProperty("secret");
});

it("allows saving edits to a signed webhook when the session omits webhook URL metadata", async () => {
  const signedWebhook = {
    ...task,
    editMark: "signed-remote",
    schedule: {
      type: "webhook",
      signature: {
        header: "x-hub-signature-256",
        encoding: "hex",
        prefix: "sha256=",
      },
      maxDeliveryAgeMinutes: null,
    },
    // Indirect/paired sessions strip `webhook` so bearer URLs are not exposed.
    webhook: undefined,
  } as unknown as ScheduledTask;
  await act(async () => root.render(null));
  h.tasks = [signedWebhook];
  await act(async () =>
    root.render(
      <ScheduledTasksSettings environmentId={EnvironmentId.make("local")} taskId={task.id} />,
    ),
  );
  const secretInput = document.getElementById(
    "scheduled-task-signature-secret",
  ) as HTMLInputElement;
  expect(secretInput.placeholder).toBe("Unchanged");
  await write("scheduled-task-prompt", "Updated prompt");
  await saveTask();
  expect(h.save).toHaveBeenCalledOnce();
  expect(h.save.mock.lastCall?.[0].input).toMatchObject({
    prompt: "Updated prompt",
    schedule: {
      type: "webhook",
      signature: {
        header: "x-hub-signature-256",
        encoding: "hex",
        prefix: "sha256=",
      },
    },
  });
});
