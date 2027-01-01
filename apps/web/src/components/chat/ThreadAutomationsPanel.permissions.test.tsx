import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { toastManager } from "../ui/toast";
import { EnvironmentId, ThreadId, ScheduledTaskId, type ScheduledTask } from "@t3tools/contracts";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({ allowed: true, toggle: vi.fn(), run: vi.fn() }));
vi.mock("../../state/session", () => ({
  useEnvironmentScope: () => state.allowed,
  readEnvironmentScope: () => state.allowed,
}));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => state.allowed }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("../../hooks/usePrivacyMode", () => import("~/test/namesShown"));
vi.mock("../../hooks/useSettings", () => ({ usePrimarySettings: () => "12-hour" }));
vi.mock("../../hooks/useNowMinute", () => ({ useNowMinute: () => "2026-10-31T12:00" }));
vi.mock("../settings/scheduledTasksSettings.logic", () => ({
  isFinishedOnceTask: () => false,
  missedRunLabel: () => null,
  relativeLabel: () => "later",
  scheduleLabel: () => "daily",
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    scheduledTasksLive: () => null,
    setScheduledTaskEnabled: "toggle",
    runScheduledTaskNow: { permissionAtom: () => null },
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: string) => (command === "toggle" ? state.toggle : state.run),
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({ data: { tasks: [task] }, error: null }),
}));
vi.mock("../ui/tooltip", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => children,
  TooltipTrigger: ({ render }: { render: React.ReactNode }) => render,
  TooltipPopup: () => null,
}));
vi.mock("../ui/toast", () => ({
  toastManager: { add: vi.fn() },
  stackedThreadToast: (x: unknown) => x,
}));

import { ThreadAutomationsPanel } from "./ThreadAutomationsPanel";
const environmentId = EnvironmentId.make("remote");
const threadId = ThreadId.make("thread");
const task = {
  id: ScheduledTaskId.make("task"),
  threadId,
  title: "Daily review",
  enabled: true,
  schedule: { type: "interval", everyMs: 60000 },
  lastRunStatus: "never",
} as ScheduledTask;
let renderer: ReactTestRenderer;
beforeEach(() => {
  state.allowed = true;
  state.toggle.mockReset().mockResolvedValue({ _tag: "Success" });
  state.run.mockReset().mockResolvedValue({ _tag: "Success" });
});
afterEach(async () => {
  if (renderer) await act(async () => renderer.unmount());
});

it.each([true, false])("runs scheduled work only with task permission (%s)", async (allowed) => {
  state.allowed = allowed;
  await act(async () => {
    renderer = create(<ThreadAutomationsPanel environmentId={environmentId} threadId={threadId} />);
  });
  const run = renderer.root.findAllByProps({ "aria-label": "Run Daily review now" })[0]!;
  await act(async () => {
    await run.props.onClick();
  });
  expect(state.run).toHaveBeenCalledTimes(allowed ? 1 : 0);
});

it("rejects a retained toggle after task permission is revoked", async () => {
  await act(async () => {
    renderer = create(<ThreadAutomationsPanel environmentId={environmentId} threadId={threadId} />);
  });
  const toggle = renderer.root
    .findAllByProps({ "aria-label": "Pause Daily review" })
    .find((node) => node.props.onCheckedChange)!;
  state.allowed = false;
  await act(async () => {
    await toggle.props.onCheckedChange(false);
  });
  expect(state.toggle).not.toHaveBeenCalled();
});

it("warns when the computer never confirms Pause or Run now", async () => {
  state.toggle.mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()));
  state.run.mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()));
  const add = vi.mocked(toastManager.add);
  add.mockClear();
  await act(async () => {
    renderer = create(<ThreadAutomationsPanel environmentId={environmentId} threadId={threadId} />);
  });
  const toggle = renderer.root
    .findAllByProps({ "aria-label": "Pause Daily review" })
    .find((node) => node.props.onCheckedChange)!;
  await act(async () => toggle.props.onCheckedChange(false));
  const run = renderer.root.findAllByProps({ "aria-label": "Run Daily review now" })[0]!;
  await act(async () => run.props.onClick());
  expect(add).toHaveBeenCalledTimes(2);
  for (const [notice] of add.mock.calls)
    expect(notice).toMatchObject({
      type: "warning",
      description: expect.stringContaining("before trying again"),
    });
});
