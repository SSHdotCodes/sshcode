import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  ThreadId,
  ScheduledTaskId,
  type ScheduledTask,
  type ScheduledTaskListResult,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

vi.mock("../../state/session", () => ({ readEnvironmentScope: () => true }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("../../hooks/usePrivacyMode", () => import("~/test/namesShown"));
vi.mock("../../hooks/useSettings", () => ({ usePrimarySettings: () => "12-hour" }));
vi.mock("../../hooks/useNowMinute", () => ({ useNowMinute: () => "2026-12-16T03:00" }));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    scheduledTasksLive: () => tasksAtom,
    setScheduledTaskEnabled: "toggle",
    runScheduledTaskNow: { permissionAtom: () => permissionAtom },
  },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../ui/tooltip", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => children,
  TooltipTrigger: ({ render, children }: { render: React.ReactNode; children?: React.ReactNode }) =>
    children ?? render,
  TooltipPopup: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("../ui/toast", () => ({
  toastManager: { add: vi.fn() },
  stackedThreadToast: (x: unknown) => x,
}));

import { ThreadAutomationsPanel } from "./ThreadAutomationsPanel";
import { useThreadDetailsFolds } from "./threadDetailsFolds";

const environmentId = EnvironmentId.make("mac");
const threadId = ThreadId.make("megathread");
const now = Date.parse("2026-12-16T03:00:00Z");
const at = (hours: number) => new Date(now + hours * 3_600_000).toISOString();
const once = (title: string, hours: number, lastRunStatus: ScheduledTask["lastRunStatus"]) =>
  ({
    id: ScheduledTaskId.make(title),
    threadId,
    title,
    enabled: true,
    schedule: { type: "once", runAt: at(hours) },
    nextRunAt: hours > 0 ? at(hours) : null,
    lastRunAt: hours > 0 ? null : at(hours),
    lastRunStatus,
    lastRunError: null,
    updatedAt: at(-48),
  }) as ScheduledTask;

const permissionAtom = Atom.make(true);
const tasksAtom = Atom.make<AsyncResult.AsyncResult<ScheduledTaskListResult, Error>>(
  AsyncResult.initial(),
);
let registry: AtomRegistry.AtomRegistry;
let tasks: ScheduledTask[];
let renderer: ReactTestRenderer;
const render = async (chat = threadId) => {
  registry.set(tasksAtom, AsyncResult.success({ tasks }));
  await act(async () => {
    renderer = create(
      <RegistryContext.Provider value={registry}>
        <ThreadAutomationsPanel environmentId={environmentId} threadId={chat} />
      </RegistryContext.Provider>,
    );
  });
};
const text = () => JSON.stringify(renderer.toJSON());

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useThreadDetailsFolds.setState({ open: {} });
  registry = AtomRegistry.make();
  tasks = [
    once("Morning summary", 6.75, "never"),
    once("3815 readiness", 4.25, "never"),
    once("Overnight Astra", 1.25, "never"),
    once("Renew iPhone profile", -3, "succeeded"),
  ];
});
afterEach(async () => {
  await act(async () => renderer.unmount());
  registry.dispose();
  vi.unstubAllGlobals();
});

it("keeps automations visible through an interruption and shows genuine load errors", async () => {
  await render();
  await act(async () => {
    registry.set(
      tasksAtom,
      AsyncResult.failure(Cause.interrupt(), {
        previousSuccess: Option.some(AsyncResult.success({ tasks })),
      }),
    );
  });
  expect(text()).toContain("Overnight Astra");
  expect(text()).not.toContain("Could not load scheduled tasks");

  await act(async () => {
    registry.set(tasksAtom, AsyncResult.success({ tasks: [once("Reconnected", 1, "never")] }));
  });
  expect(text()).toContain("Reconnected");

  await act(async () => {
    registry.set(
      tasksAtom,
      AsyncResult.failure(Cause.combine(Cause.interrupt(), Cause.fail(new Error("Access denied")))),
    );
  });
  expect(text()).toContain("Could not load scheduled tasks");
  expect(text()).toContain("Access denied");
});

it("shows the next event and keeps later and finished automations one tap away", async () => {
  await render();
  expect(text()).toContain("Overnight Astra");
  expect(text()).not.toContain("Morning summary");
  expect(text()).not.toContain("Renew iPhone profile");

  const fold = renderer.root.findByProps({ "aria-expanded": false });
  expect(text()).toContain("(3)");
  await act(async () => fold.props.onClick());
  expect(text()).toContain("Morning summary");
  expect(text()).toContain("Renew iPhone profile");
  // Every control of a folded row is there once the fold is open.
  expect(renderer.root.findAllByProps({ "aria-label": "Run Morning summary now" })).not.toEqual([]);
  expect(renderer.root.findAllByProps({ "aria-label": "Edit Renew iPhone profile" })).not.toEqual(
    [],
  );
});

it("remembers the open fold for the section across chats", async () => {
  await render();
  await act(async () => renderer.root.findByProps({ "aria-expanded": false }).props.onClick());
  await act(async () => renderer.unmount());

  const otherChat = ThreadId.make("other");
  tasks = tasks.map((task) => ({ ...task, threadId: otherChat }));
  await render(otherChat);
  expect(text()).toContain("Morning summary");
  expect(renderer.root.findAllByProps({ "aria-expanded": true })).not.toEqual([]);
});

it("marks a failed run for the owner and never folds it", async () => {
  tasks = [...tasks, once("Nightly export", -1, "failed")];
  await render();
  expect(text()).toContain("Nightly export");
  expect(text()).toContain("Failed");
  expect(text()).not.toContain("Morning summary");
});

it("tells a held routine apart from one sent to a bot", async () => {
  tasks = [{ ...once("Daily check", -1, "succeeded"), lastRunHeldByBot: true }];
  await render();
  await act(async () => renderer.root.findByProps({ "aria-expanded": false }).props.onClick());
  expect(text()).toContain("Held while the bot was paused");
  expect(text()).not.toContain("Last sent");
});

it("reports a scheduled message as sent even when the agent can still fail", async () => {
  tasks = [
    {
      ...once("Recount the fleet", -1, "succeeded"),
      schedule: { type: "interval", everyMs: 60_000 },
      enabled: false,
    },
  ];
  await render();
  expect(text()).toContain("Last sent 1h ago");
  expect(text()).not.toContain("succeeded");
});

it("never calls an overdue time the next run in the chat tooltip", async () => {
  tasks = [
    {
      ...once("Recount the fleet", -2, "succeeded"),
      schedule: { type: "interval", everyMs: 3_600_000 },
      nextRunAt: at(-1),
    },
  ];
  await render();
  const labels = renderer.root.findAllByType("span").map((label) => label.children.join(""));
  expect(labels).not.toContain("Next 1h ago");
  expect(labels).toContain("Due 1h ago");
  expect(labels).toContain("Last sent 2h ago");
});

it("does not offer pause or active run controls on a finished one-time message", async () => {
  await render();
  await act(async () => renderer.root.findByProps({ "aria-expanded": false }).props.onClick());
  // A sent one-time message has nothing left to pause or send again.
  expect(renderer.root.findAllByProps({ "aria-label": "Pause Renew iPhone profile" })).toHaveLength(
    0,
  );
  expect(
    renderer.root.findAllByProps({ "aria-label": "Resume Renew iPhone profile" }),
  ).toHaveLength(0);
  const runButtons = renderer.root.findAllByProps({ "aria-label": "Run Renew iPhone profile now" });
  expect(runButtons.length).toBeGreaterThan(0);
  expect(runButtons.every((button) => button.props.disabled === true)).toBe(true);
  // A future one-time message still has both controls enabled.
  expect(
    renderer.root.findAllByProps({ "aria-label": "Pause Morning summary" }).length,
  ).toBeGreaterThan(0);
  const futureRun = renderer.root.findAllByProps({ "aria-label": "Run Morning summary now" })[0]!;
  expect(futureRun.props.disabled).toBe(false);
});
