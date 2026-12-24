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
        environmentId={EnvironmentId.make("local")}
        task={task}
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
          environmentId={EnvironmentId.make("local")}
          task={{ ...task, ...fields }}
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
    environmentId: "local",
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
