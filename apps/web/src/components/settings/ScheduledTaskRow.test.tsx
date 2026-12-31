// @vitest-environment jsdom
import { EnvironmentId, type ScheduledTask, TurnItemId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { remove, confirm, toggle } = vi.hoisted(() => ({
  toggle: vi.fn(),
  remove: vi.fn(async () => ({ _tag: "Success" })),
  confirm: vi.fn<(message: string) => Promise<boolean>>(),
}));
vi.mock("@effect/atom-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@effect/atom-react")>()),
  useAtomValue: () => true,
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (_command: unknown, options?: { label?: string }) =>
    options?.label === "scheduled task delete"
      ? remove
      : options?.label === "scheduled task enabled"
        ? toggle
        : vi.fn(),
}));
vi.mock("../../hooks/usePrivacyMode", () => import("~/test/namesShown"));
vi.mock("../../hooks/useSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../hooks/useSettings")>()),
  usePrimarySettings: () => "locale",
  usePrimarySettingsAvailable: () => true,
}));
vi.mock("~/state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/session")>()),
  readEnvironmentScope: () => true,
}));
vi.mock("../../confirmDialog", () => ({ requestConfirmDialog: confirm }));
vi.mock("../../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/environments")>()),
  usePrimaryEnvironment: () => null,
  useEnvironment: () => null,
}));
// This task has neither a chat it writes to nor one its last run started.
vi.mock("../../state/entities", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/entities")>()),
  useThreadShell: () => null,
}));

import { ScheduledTaskRow } from "./ScheduledTasksSettings";

const task = {
  id: "task",
  title: "Nightly check",
  prompt: "say hi",
  enabled: true,
  schedule: { type: "fixed_time", timeOfDay: "09:00" },
  nextRunAt: null,
  lastRunAt: null,
  lastRunStatus: null,
  lastRunError: null,
} as unknown as ScheduledTask;

it("asks before deleting a scheduled task and keeps it on Cancel", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.defineProperty(Element.prototype, "getAnimations", {
    configurable: true,
    value: () => [],
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <ScheduledTaskRow
        environmentId={EnvironmentId.make("desk")}
        task={task}
        onHistory={() => {}}
        onEdit={() => {}}
      />,
    ),
  );
  const chooseDelete = async () => {
    await act(async () =>
      host.querySelector<HTMLElement>('[aria-label="Actions for Nightly check"]')!.click(),
    );
    await act(async () =>
      [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
        .find((item) => item.textContent === "Delete")!
        .click(),
    );
  };

  confirm.mockResolvedValueOnce(false);
  await chooseDelete();
  expect(confirm).toHaveBeenCalledWith(
    'Delete scheduled task "Nightly check"?\nChats it already started are kept.',
    { variant: "destructive" },
  );
  expect(remove).not.toHaveBeenCalled();

  confirm.mockResolvedValueOnce(true);
  await chooseDelete();
  expect(remove).toHaveBeenCalledOnce();

  await act(async () => root.unmount());
  host.remove();
  Reflect.deleteProperty(Element.prototype, "getAnimations");
  vi.unstubAllGlobals();
});

it("offers Pause while the question is open, and lets an earlier Keep running stand", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const id = TurnItemId.make("schedule-pause:run");
  const show = (fields: Partial<ScheduledTask>) =>
    act(async () =>
      root.render(
        <ScheduledTaskRow
          environmentId={EnvironmentId.make("desk")}
          task={{ ...task, ...fields }}
          onHistory={() => {}}
          onEdit={() => {}}
        />,
      ),
    );
  const pause = () => host.querySelector<HTMLElement>('[aria-label="Pause Nightly check"]');

  await show({ pauseQuestion: { id } });
  expect(host.textContent).toContain("Found nothing new 3 times in a row");
  const kept = { ...task, pauseQuestion: { id, keepsRunning: true } };
  toggle.mockResolvedValueOnce({ _tag: "Success", value: { task: kept } });
  await act(async () => pause()!.click());
  expect(toggle).toHaveBeenCalledWith({
    environmentId: "desk",
    input: { id: "task", enabled: false, pauseQuestionId: id },
  });
  expect(host.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("true");

  for (const fields of [
    { pauseQuestion: kept.pauseQuestion },
    { enabled: false, pauseQuestion: { id } },
    {},
  ]) {
    await show(fields);
    expect(host.textContent).not.toContain("Found nothing new");
    expect(pause()).toBeNull();
  }

  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("says a message that names its own task once", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const shown = async (title: string, prompt: string) => {
    await act(async () =>
      root.render(
        <ScheduledTaskRow
          environmentId={EnvironmentId.make("desk")}
          task={{ ...task, title, prompt }}
          onHistory={() => {}}
          onEdit={() => {}}
        />,
      ),
    );
    return host.textContent.split("Look at the orders").length - 1;
  };

  expect(await shown("Look at the orders", "Look at the orders\n")).toBe(1);
  expect(await shown("Look at the orders", "Look at the orders\nand the refunds")).toBe(2);

  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("shows that a paused bot held a routine for later", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <ScheduledTaskRow
          environmentId={EnvironmentId.make("desk")}
          task={{
            ...task,
            lastRunStatus: "succeeded",
            lastRunAt: "2027-01-01T13:00:00.000Z",
            lastRunHeldByBot: true,
          }}
          onHistory={() => {}}
          onEdit={() => {}}
        />,
      ),
    );
    expect(host.textContent).toContain("Held while the bot was paused");
    expect(host.textContent).not.toContain("Last sent");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
