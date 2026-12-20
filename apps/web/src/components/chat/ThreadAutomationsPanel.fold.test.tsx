import { EnvironmentId, ThreadId, ScheduledTaskId, type ScheduledTask } from "@t3tools/contracts";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({ tasks: [] as unknown[] }));
vi.mock("../../state/session", () => ({ readEnvironmentScope: () => true }));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => true }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("../../hooks/useNowMinute", () => ({ useNowMinute: () => "2026-12-16T03:00" }));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    scheduledTasksLive: () => null,
    setScheduledTaskEnabled: "toggle",
    runScheduledTaskNow: { permissionAtom: () => null },
  },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({ data: { tasks: state.tasks }, error: null }),
}));
vi.mock("../ui/tooltip", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => children,
  TooltipTrigger: ({ render, children }: { render: React.ReactNode; children?: React.ReactNode }) =>
    children ?? render,
  TooltipPopup: () => null,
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

let renderer: ReactTestRenderer;
const render = async (chat = threadId) => {
  await act(async () => {
    renderer = create(<ThreadAutomationsPanel environmentId={environmentId} threadId={chat} />);
  });
};
const text = () => JSON.stringify(renderer.toJSON());

beforeEach(() => {
  useThreadDetailsFolds.setState({ open: {} });
  state.tasks = [
    once("Morning summary", 6.75, "never"),
    once("3815 readiness", 4.25, "never"),
    once("Overnight Astra", 1.25, "never"),
    once("Renew iPhone profile", -3, "succeeded"),
  ];
});
afterEach(async () => {
  await act(async () => renderer.unmount());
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
  state.tasks = (state.tasks as ScheduledTask[]).map((task) => ({ ...task, threadId: otherChat }));
  await render(otherChat);
  expect(text()).toContain("Morning summary");
  expect(renderer.root.findAllByProps({ "aria-expanded": true })).not.toEqual([]);
});

it("marks a failed run for the owner and never folds it", async () => {
  state.tasks = [...state.tasks, once("Nightly export", -1, "failed")];
  await render();
  expect(text()).toContain("Nightly export");
  expect(text()).toContain("Failed");
  expect(text()).not.toContain("Morning summary");
});
