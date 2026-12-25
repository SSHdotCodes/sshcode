// @vitest-environment jsdom
import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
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
  readers: new Set<() => void>(),
  save: vi.fn(),
  computer: {
    environmentId: "local",
    label: "Mac",
    connection: { phase: "connected" },
    serverConfig: { environment: { platform: { os: "darwin" }, capabilities: {} } },
  },
}));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useNavigate: () => vi.fn(),
  useLocation: () => "",
}));
vi.mock("@effect/atom-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@effect/atom-react")>()),
  useAtomValue: (atom: unknown) => (atom === "providers" ? [provider] : true),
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
    options?.label === "scheduled task upsert" ? h.save : vi.fn(),
}));
vi.mock("../../state/entities", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/entities")>()),
  useProjects: () => [{ id: "project", environmentId: "local", title: "App" }],
}));
vi.mock("../../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/environments")>()),
  usePrimaryEnvironment: () => null,
  useEnvironment: () => h.computer,
  useEnvironments: () => ({ isReady: true, error: null, refresh: vi.fn() }),
}));
vi.mock("../../hooks/useSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../hooks/useSettings")>()),
  useEnvironmentSettings: () => DEFAULT_UNIFIED_SETTINGS,
  usePrimarySettings: () => "locale",
  usePrimarySettingsAvailable: () => true,
}));
vi.mock("~/state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/session")>()),
  readEnvironmentScope: () => true,
}));
vi.mock("../WorktreeBaseBranchPicker", () => ({ WorktreeBaseBranchPicker: () => null }));
vi.mock("../chat/ProviderModelPicker", () => ({ ProviderModelPicker: () => null }));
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

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Element.prototype.getAnimations = () => [];
  h.save.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  h.tasks = [task];
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root.render(
      <ScheduledTasksSettings environmentId={EnvironmentId.make("local")} taskId={task.id} />,
    ),
  );
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it("does not start a task again that was paused elsewhere while it was edited", async () => {
  expect(enabled().getAttribute("aria-checked")).toBe("true");
  await serverHas([{ ...task, enabled: false }]);
  expect(enabled().getAttribute("aria-checked")).toBe("false");
  await saveTask();
  expect(h.save.mock.lastCall?.[0].input).toMatchObject({ id: "task", enabled: false });
});

it("keeps the choice made in the dialog", async () => {
  await act(async () => enabled().click());
  await serverHas([{ ...task, title: "Renamed elsewhere" }]);
  expect(enabled().getAttribute("aria-checked")).toBe("false");
  await saveTask();
  expect(h.save.mock.lastCall?.[0].input).toMatchObject({ id: "task", enabled: false });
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
  const write = (id: string, text: string) =>
    act(async () => {
      const field = document.getElementById(id) as HTMLInputElement | HTMLTextAreaElement;
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(
        field,
        text,
      );
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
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
