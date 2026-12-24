// @vitest-environment jsdom
import {
  EnvironmentId,
  type OrchestrationV2TurnItem,
  SCHEDULE_PAUSE_QUESTION,
  type ScheduledTask,
  TurnItemId,
} from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  allowed: true,
  tasks: undefined as ReadonlyArray<unknown> | undefined,
  setEnabled: vi.fn(),
}));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => state.allowed }));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    scheduledTasksLive: () => null,
    setScheduledTaskEnabled: { permissionAtom: () => null },
  },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({ data: state.tasks && { tasks: state.tasks }, error: null }),
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.setEnabled }));

import { SchedulePauseRow } from "./SchedulePauseRow";

const id = TurnItemId.make("schedule-pause:run");
const item = {
  id,
  type: "system_notice",
  message: SCHEDULE_PAUSE_QUESTION,
} as Extract<OrchestrationV2TurnItem, { type: "system_notice" }>;
const task = (fields: Partial<ScheduledTask>) => ({
  id: "task",
  enabled: true,
  pauseQuestion: { id },
  ...fields,
});

let host: HTMLElement;
let root: Root;
const show = async (tasks: ReadonlyArray<unknown> | undefined) => {
  state.tasks = tasks;
  await act(async () =>
    root.render(
      <SchedulePauseRow item={{ ...item }} environmentId={EnvironmentId.make("tower")} />,
    ),
  );
  return [
    host.querySelector("span")!.textContent,
    ...[...host.querySelectorAll("button")].map((button) => button.textContent),
  ];
};
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.allowed = true;
  state.setEnabled.mockReset().mockResolvedValue({ _tag: "Success" });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("says where the question stands, from the live schedule", async () => {
  expect(await show([task({})])).toEqual([
    SCHEDULE_PAUSE_QUESTION,
    "Pause schedule",
    "Keep running",
  ]);
  expect(await show([task({ enabled: false })])).toEqual(["Schedule paused", "Resume"]);
  expect(await show([task({ pauseQuestion: { id, keepsRunning: true } })])).toEqual([
    "Keeps running",
  ]);
  // Not loaded, taken back, asked again later in the chat, deleted: the line, with nothing to press.
  for (const tasks of [
    undefined,
    [task({ pauseQuestion: undefined })],
    [task({ pauseQuestion: { id: TurnItemId.make("schedule-pause:later") } })],
    [],
  ])
    expect(await show(tasks)).toEqual([SCHEDULE_PAUSE_QUESTION]);
});

it("answers this question on the computer that owns the schedule", async () => {
  const press = async (label: string) => {
    await act(async () =>
      [...host.querySelectorAll("button")].find((b) => b.textContent === label)!.click(),
    );
    return state.setEnabled.mock.lastCall?.[0];
  };
  await show([task({})]);
  expect(await press("Pause schedule")).toEqual({
    environmentId: "tower",
    input: { id: "task", enabled: false, pauseQuestionId: id },
  });
  expect(await press("Keep running")).toEqual({
    environmentId: "tower",
    input: { id: "task", enabled: true, pauseQuestionId: id },
  });
  await show([task({ enabled: false })]);
  expect(await press("Resume")).toEqual({
    environmentId: "tower",
    input: { id: "task", enabled: true },
  });
});

it("offers nothing to press to someone who may only read", async () => {
  state.allowed = false;
  await show([task({})]);
  expect([...host.querySelectorAll("button")].every((button) => button.disabled)).toBe(true);
});
