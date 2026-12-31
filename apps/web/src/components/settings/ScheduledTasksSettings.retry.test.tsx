// @vitest-environment jsdom
import { EnvironmentId } from "@t3tools/contracts";
import { RegistryContext } from "@effect/atom-react";
import { Atom, AtomRegistry } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { query, computer } = vi.hoisted(() => ({
  query: { data: null as unknown, error: null as string | null, refresh: vi.fn() },
  computer: {
    environmentId: "local",
    label: "Mac",
    connection: { phase: "connected" },
    serverConfig: { environment: { platform: { os: "darwin" } } },
  },
}));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useNavigate: () => vi.fn(),
  useLocation: () => "",
  Link: ({ params, children }: { params: { threadId: string }; children?: ReactNode }) => (
    <a href={params.threadId}>{children}</a>
  ),
}));
vi.mock("../../state/query", () => ({ useEnvironmentQuery: () => query }));
vi.mock("../../hooks/usePrivacyMode", () => import("~/test/namesShown"));
vi.mock("../../hooks/useSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../hooks/useSettings")>()),
  usePrimarySettings: () => "locale",
}));
vi.mock("../../state/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/server")>();
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      upsertScheduledTask: { permissionAtom: () => allowed },
    },
  };
});
vi.mock("../../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/environments")>()),
  usePrimaryEnvironment: () => null,
  useEnvironment: () => null,
  useEnvironments: () => ({ isReady: true, error: null, refresh: vi.fn() }),
}));
const question = Atom.make(false);
vi.mock("../../state/threads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/threads")>();
  const { Atom } = await import("effect/reactivity");
  const chat = Atom.family((id: string) =>
    Atom.make((get) => ({
      id,
      environmentId: "local",
      runtime: { status: id === "broken" ? "failed" : "completed" },
      latestRun: { runId: "current" },
      hasPendingApprovals: false,
      hasPendingUserInput: id === "asking" && get(question),
      hasActionableProposedPlan: false,
      pendingBackgroundTasks: [],
    })),
  );
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      threadShellAtom: ({ threadId }: { threadId: string }) => chat(threadId),
    },
  };
});
vi.mock("./SettingsScopeContext", () => ({
  useOptionalSettingsScope: () => null,
  useSettingsScope: () => ({
    scope: { kind: "all", environmentIds: [EnvironmentId.make("local")] },
    environments: [computer],
    connectedEnvironments: [computer],
    environment: computer,
  }),
}));

import { ScheduledTasksSettings } from "./ScheduledTasksSettings";

it("can ask again for scheduled tasks that could not be read", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  query.error = "Could not list schedule tasks.";
  query.refresh.mockImplementation(() => {
    query.error = null;
    query.data = { tasks: [] };
  });
  await act(async () => root.render(<ScheduledTasksSettings />));
  expect(host.textContent).toContain("Could not load scheduled tasks");
  const retry = [...host.querySelectorAll("button")].find((b) => b.textContent === "Try again");
  await act(async () => retry?.click());
  await act(async () => root.render(<ScheduledTasksSettings key="again" />));
  expect(host.textContent).toContain("No scheduled tasks");
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("lists what runs next first and leaves a row in place while the page is open", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const task = (title: string, minutes: number, enabled = true) => ({
    id: title,
    title,
    prompt: "say hi",
    enabled,
    schedule: { type: "interval", everyMs: 3_600_000 },
    nextRunAt: enabled ? new Date(Date.now() + minutes * 60_000).toISOString() : null,
    lastRunAt: null,
    lastRunStatus: "never",
    lastRunError: null,
  });
  const titles = () => [...host.querySelectorAll("article h3")].map((title) => title.textContent);
  query.error = null;
  query.data = { tasks: [task("Late", 300), task("Soon", 5)] };
  const show = () => act(async () => root.render(<ScheduledTasksSettings />));
  await show();
  expect(titles()).toEqual(["Soon", "Late"]);
  query.data = { tasks: [task("New", 900), task("Late", 300), task("Soon", 0, false)] };
  await show();
  expect(titles()).toEqual(["New", "Soon", "Late"]);
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("says when the agent of the latest run failed, first in the list and with its chat one click away", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  // The message went out both times, which is all the server's own status says.
  const task = (title: string, minutes: number, lastRunThreadId: string) => ({
    id: title,
    title,
    prompt: "say hi",
    enabled: true,
    schedule: { type: "interval", everyMs: 3_600_000 },
    threadId: null,
    lastRunThreadId,
    nextRunAt: new Date(Date.now() + minutes * 60_000).toISOString(),
    lastRunAt: new Date(Date.now() - 60_000).toISOString(),
    lastRunStatus: "succeeded",
    lastRunError: null,
  });
  query.error = null;
  query.data = { tasks: [task("Soon", 5, "fine"), task("Late", 300, "broken")] };
  await act(async () => root.render(<ScheduledTasksSettings />));
  const [first, second] = host.querySelectorAll("article");
  expect(first?.textContent).toMatch(/Last run failed (?:just now|\d+m ago)/u);
  expect(first?.textContent).not.toContain("Last sent");
  expect(first?.querySelector(".text-destructive")?.textContent).toContain("Last run failed");
  expect(first?.querySelector("h3")?.textContent).toBe("Late");
  expect(first?.querySelector("a")?.getAttribute("href")).toBe("broken");
  expect(second?.textContent).not.toContain("failed");
  expect(second?.querySelector("a")?.textContent).toContain("Last sent");
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("names a failed newest run in place of last sent, and says why", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const task = (
    title: string,
    lastRunStatus: "failed" | "succeeded",
    lastRunError: string | null,
  ) => ({
    id: title,
    title,
    prompt: "say hi",
    enabled: true,
    schedule: { type: "interval", everyMs: 3_600_000 },
    threadId: null,
    lastRunThreadId: null,
    nextRunAt: new Date(Date.now() + 5 * 60_000).toISOString(),
    lastRunAt: new Date(Date.now() - 60_000).toISOString(),
    lastRunStatus,
    lastRunError,
  });
  query.error = null;
  query.data = {
    tasks: [
      task("Failed newest", "failed", "Could not start its chat."),
      task("Recovered newest", "succeeded", "An older run could not start."),
    ],
  };
  await act(async () => root.render(<ScheduledTasksSettings />));
  const rows = [...host.querySelectorAll("article")];
  const failedRow = rows.find((row) => row.querySelector("h3")?.textContent === "Failed newest");
  const recoveredRow = rows.find(
    (row) => row.querySelector("h3")?.textContent === "Recovered newest",
  );
  expect(failedRow?.textContent).toMatch(/Last run failed (?:just now|\d+m ago)/u);
  expect(failedRow?.textContent).not.toContain("Last sent");
  expect(failedRow?.textContent).not.toContain("Couldn't start");
  expect(failedRow?.textContent).toContain("Could not start its chat.");
  expect(failedRow?.querySelector(".text-destructive")?.textContent).toContain("Last run failed");
  expect(recoveredRow?.textContent).toMatch(/Last sent (?:just now|\d+m ago)/u);
  expect(recoveredRow?.textContent).not.toContain("An older run could not start.");
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("drops Sent on a finished one-time task whose agent failed, and names failures without a time", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const past = new Date(Date.now() - 60_000).toISOString();
  query.error = null;
  query.data = {
    tasks: [
      {
        id: "once-failed-agent",
        title: "One-time agent failure",
        prompt: "say hi",
        enabled: true,
        schedule: { type: "once", runAt: past },
        threadId: null,
        lastRunThreadId: "broken",
        nextRunAt: null,
        lastRunAt: past,
        lastRunStatus: "succeeded",
        lastRunError: null,
      },
      {
        id: "failed-without-time",
        title: "Failed without time",
        prompt: "say hi",
        enabled: false,
        schedule: { type: "interval", everyMs: 3_600_000 },
        threadId: null,
        lastRunThreadId: null,
        nextRunAt: null,
        lastRunAt: null,
        lastRunStatus: "failed",
        lastRunError: "Could not start.",
      },
    ],
  };
  await act(async () => root.render(<ScheduledTasksSettings />));
  const finishedButton = [...host.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("Finished"),
  );
  await act(async () => finishedButton?.click());
  const rows = [...host.querySelectorAll("article")];
  const onceRow = rows.find(
    (row) => row.querySelector("h3")?.textContent === "One-time agent failure",
  );
  const timelessFailure = rows.find(
    (row) => row.querySelector("h3")?.textContent === "Failed without time",
  );
  expect(onceRow?.textContent).not.toContain("Sent ");
  expect(onceRow?.querySelector(".text-destructive")?.textContent).toContain("Last run failed");
  expect(onceRow?.querySelector("a")?.getAttribute("href")).toBe("broken");
  expect(timelessFailure?.textContent).toContain("Paused");
  expect(timelessFailure?.querySelector(".text-destructive")?.textContent).toContain(
    "Last run failed",
  );
  expect(timelessFailure?.textContent).toContain("Could not start.");
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("shows only the waiting schedule in a reused chat and keeps its history open after an answer", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const past = new Date(Date.now() - 60_000).toISOString();
  const sent = (id: string) => ({
    id,
    title: id,
    prompt: id,
    enabled: true,
    schedule: { type: "once", runAt: past },
    threadId: "asking",
    lastRunId: id,
    nextRunAt: null,
    lastRunAt: past,
    lastRunStatus: "succeeded",
    lastRunError: null,
  });
  query.error = null;
  const tasks = [sent("previous"), sent("current")];
  const run = {
    id: "run",
    dispatchStatus: "dispatched",
    trigger: "scheduled",
    scheduledAt: past,
    dispatchedAt: past,
  };
  query.data = { tasks, runs: [{ ...run, needs: "input", runStatus: "running" }] };
  const registry = AtomRegistry.make();
  try {
    const show = () =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <ScheduledTasksSettings />
        </RegistryContext.Provider>,
      );
    await act(async () => show());
    expect(host.textContent).toContain("Finished2");
    await act(async () => registry.set(question, true));
    expect(host.querySelector("article h3")?.textContent).toBe("current");
    expect(host.textContent).toContain("Last run needs you");
    expect(host.querySelector("article a")?.getAttribute("href")).toBe("asking");
    expect(host.textContent).toContain("Finished1");
    expect(host.querySelector('[aria-label="Enable current"]')).toBeNull();
    await act(async () =>
      host.querySelector<HTMLElement>('[aria-label="Actions for current"]')!.click(),
    );
    await act(async () =>
      [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
        .find((item) => item.textContent === "Run history")!
        .click(),
    );
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain("Run history · current");
    expect(dialog?.textContent).toContain("Needs you");
    query.refresh.mockImplementationOnce(() => {
      query.data = { tasks, runs: [{ ...run, runStatus: "completed" }] };
      show();
    });
    await act(async () => registry.set(question, false));
    expect(host.textContent).toContain("Finished2");
    expect(host.textContent).not.toContain("Last run needs you");
    expect(dialog?.isConnected).toBe(true);
    expect(dialog?.textContent).toContain("Sent · completed");
  } finally {
    query.refresh.mockReset();
    await act(async () => root.unmount());
    registry.dispose();
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("keeps a one-time failure visible among successful messages without offering to enable it", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const past = new Date(Date.now() - 60_000).toISOString();
  const sent = (id: string) => ({
    id,
    title: id,
    prompt: "Review",
    enabled: true,
    schedule: { type: "once", runAt: past },
    threadId: null,
    lastRunThreadId: id,
    nextRunAt: null,
    lastRunAt: past,
    lastRunStatus: "succeeded",
    lastRunError: null,
  });
  query.error = null;
  query.data = { tasks: [sent("fine"), sent("broken")] };
  try {
    await act(async () => root.render(<ScheduledTasksSettings />));
    expect(host.textContent).toContain("Last run failed");
    expect(host.querySelector("article a")?.getAttribute("href")).toBe("broken");
    expect(host.querySelector('[aria-label="Enable broken"]')).toBeNull();
    expect(host.textContent).toContain("Finished1");
    const finished = [...host.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Finished"),
    );
    await act(async () => finished!.click());
    expect([...host.querySelectorAll("article h3")].map((h) => h.textContent)).toEqual([
      "broken",
      "fine",
    ]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
