// @vitest-environment jsdom
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  hidden: false,
  teamKey: undefined as string | undefined,
  navigate: vi.fn().mockResolvedValue(undefined),
  subagents: [] as unknown[],
  shells: [] as unknown[],
  liveShell: null as ReturnType<typeof chat> | null,
  removed: new Set<string>(),
  finished: [] as unknown[],
  deleted: new Set<string>(),
  finishedRead: "settled" as string,
  usage: null as unknown,
  computers: [] as unknown[],
  readAgain: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => state.navigate,
  useRouter: () => ({ state: { location: { state: { __TSR_key: state.teamKey } } } }),
  useLocation: ({ select }: { select: (location: unknown) => unknown }) =>
    select({ state: state.navigate.mock.lastCall?.[0]?.state ?? { __TSR_key: state.teamKey } }),
}));
vi.mock("../../hooks/usePrivacyMode", () => ({
  usePrivacyMode: () => state.hidden,
  privateNameNow: (_kind: string, _id: string, title: string) =>
    state.hidden ? "Hidden chat" : title,
  usePrivacyLabel: () => (_kind: string, _id: string, title: string) =>
    state.hidden ? "Hidden chat" : title,
}));
vi.mock("../../hooks/useClockTimeFormatter", () => ({
  useClockTimeFormatter: () => (ms: number) => new Date(ms).toISOString().slice(11, 16),
}));
vi.mock("../../state/entities", () => ({
  useThreadShell: () => ({ title: "Lead" }),
  readThreadShell: (ref: { threadId: string; environmentId: string }) =>
    state.shells.find((item) => {
      const shell = item as ReturnType<typeof chat>;
      return shell.id === ref.threadId && shell.environmentId === ref.environmentId;
    }) ?? { deletedAt: null },
  useThreadShellPart: (ref: { threadId: string }, select: (shell: unknown) => unknown) => {
    const shell =
      state.liveShell ?? state.shells.find((item) => (item as { id: string }).id === ref.threadId);
    return shell ? select(shell) : null;
  },
  useThreadProjectionPart: (_ref: unknown, select: (projection: unknown) => unknown) =>
    select({ subagents: state.subagents }),
  useChildThreadInputs: () => [],
  useWorkingSubagents: () => [],
  useServerConfigs: () => new Map(),
  useThreadStatus: () => "live",
}));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ environments: state.computers }),
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (atom: unknown) => ({
    data: atom === "usage" ? state.usage : null,
    refresh: () => {},
    isPending: false,
  }),
}));
vi.mock("../../state/relatedThreadShells", () => ({ useRelatedThreadShells: () => state.shells }));
vi.mock("../../state/server", () => ({
  serverEnvironment: { needsYou: () => null, threadUsage: () => "usage" },
}));
vi.mock("../../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("../../state/subagentStart", () => ({
  useRemovedSubagents: () => ({ removed: state.removed, remove: () => {} }),
}));
vi.mock("../../state/threads", () => ({
  useThreadFamily: () => {},
  useDeletedFinishedIds: () => state.deleted,
  useFinishedSubagents: () => ({
    subagents: state.finished,
    read: state.finishedRead,
    readAgain: state.readAgain,
  }),
}));
vi.mock("../chat/AgentElapsed", () => ({ AgentElapsed: () => null }));
vi.mock("../chat/ThreadRelationshipIcon", () => ({ ThreadRelationshipIcon: () => null }));
vi.mock("../RelativeTimeLabel", () => ({ RelativeTimeLabel: () => null }));
vi.mock("../ui/sidebar", () => ({
  SidebarInset: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../WorkspacePageHeader", () => ({
  WorkspacePageHeader: ({ children }: { children: ReactNode }) => children,
}));

import { TeamPage } from "./TeamPage";
import { SubagentStepper } from "../chat/SubagentStepper";

let renderer: ReactTestRenderer;

afterEach(async () => {
  await act(async () => renderer?.unmount());
  vi.unstubAllGlobals();
  state.removed = new Set();
  state.finished = [];
  state.deleted.clear();
  state.finishedRead = "settled";
  state.usage = null;
  state.computers = [];
  state.hidden = false;
  state.teamKey = undefined;
  state.liveShell = null;
  state.navigate.mockClear();
});

const at = (time: string) => DateTime.makeUnsafe(`2026-12-24T${time}:00.000Z`);

/** A task that its lead has on record as finished. */
const finished = (id: string) => ({
  id: `task:${id}`,
  childThreadId: `chat:${id}`,
  title: id,
  prompt: id,
  driver: "claudeAgent",
  providerInstanceId: "claude",
  status: "completed",
  result: "The first answer",
  startedAt: at("10:00"),
  completedAt: at("10:10"),
  updatedAt: at("10:10"),
});
const chat = (id: string, source: Record<string, unknown>) => ({
  environmentId: "desk",
  id: `chat:${id}`,
  title: id,
  source: {
    status: "completed",
    activityRunStatus: null,
    latestRunRequestedAt: at("10:00"),
    updatedAt: at("10:10"),
    ...source,
  },
});

const groups = () =>
  Object.fromEntries(
    renderer.root
      .findAllByType("section")
      .map((section) => [
        section.props["aria-label"],
        section
          .findAllByType("button")
          .map((button) => String(button.props["aria-label"]).replace("Open ", "")),
      ]),
  );

// Check the words on screen, including text split across elements. Serialized props
// include the substring "older" even in the input's placeholder color class.
function renderedText(node: ReturnType<ReactTestRenderer["toJSON"]>): string {
  if (!node) return "";
  if (Array.isArray(node)) return node.map(renderedText).join("");
  return (node.children ?? [])
    .map((child) => (typeof child === "string" ? child : renderedText(child)))
    .join("");
}

it("places each subagent by what its chat does now, as the panel beside the lead does", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.subagents = ["done", "more work", "tries again", "limited", "taken off"].map(finished);
  state.removed = new Set(["task:taken off"]);
  state.shells = [
    chat("done", {}),
    chat("more work", {
      status: "running",
      activityRunStatus: "running",
      activityRunStartedAt: at("11:00"),
      latestRunRequestedAt: at("11:00"),
    }),
    chat("tries again", {
      status: "failed",
      providerRetryAt: "2026-12-24T11:05:00.000Z",
      latestRunRequestedAt: at("11:01"),
      latestRunStartedAt: at("11:01"),
      latestRunCompletedAt: at("11:02"),
    }),
    chat("limited", {
      limitRecovery: {
        runId: "run:limited",
        resetAt: "2026-12-24T15:00:00.000Z",
        autoResume: true,
        delegated: { resetAt: "2026-12-24T15:00:00.000Z", planName: "Claude" },
      },
    }),
  ];
  await act(async () => {
    renderer = create(
      <TeamPage environmentId={EnvironmentId.make("desk")} threadId={ThreadId.make("lead")} />,
    );
  });
  expect(groups()).toEqual({
    Running: ["more work", "tries again"],
    Paused: ["limited"],
    Finished: ["done"],
  });
  expect(JSON.stringify(renderer.toJSON())).toContain("2 running · 1 paused · 1 finished");
  expect(renderedText(renderer.toJSON())).toContain("Paused · Claude limit · resumes 15:00");
});

it("says which computer went away instead of what its subagents did last", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.computers = [
    { environmentId: "desk", label: "Desk", connection: { phase: "connected" } },
    { environmentId: "tower", label: "Tower", connection: { phase: "reconnecting" } },
  ];
  const working = { status: "running", completedAt: null, progress: "Writes a test" };
  state.subagents = [
    { ...finished("near"), ...working },
    { ...finished("far"), ...working, remote: { environmentId: "tower" } },
    { ...finished("far and done"), remote: { environmentId: "tower" } },
  ];
  state.shells = [];
  await act(async () => {
    renderer = create(
      <TeamPage environmentId={EnvironmentId.make("desk")} threadId={ThreadId.make("lead")} />,
    );
  });
  const row = (name: string) =>
    renderer.root
      .findByProps({ "aria-label": `Open ${name}` })
      .findAllByType("span")
      .flatMap((span) => span.children.filter((child) => typeof child === "string"));
  expect(row("near")).toContain("Writes a test");
  expect(row("far")).toContain("Reconnecting");
  expect(row("far")).not.toContain("Writes a test");
  expect(row("far and done")).toContain("The first answer");
  expect(groups()).toEqual({ Running: ["near"], Unreachable: ["far"], Finished: ["far and done"] });
  expect(renderedText(renderer.toJSON())).toContain("1 running · 1 unreachable · 1 finished");
});

it("says what each subagent cost, and has no such column where nothing has a price", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.subagents = ["cheap", "elsewhere"].map(finished);
  state.shells = [chat("cheap", {}), chat("elsewhere", {})];
  const show = async () => {
    await act(async () => renderer?.unmount());
    await act(async () => {
      renderer = create(
        <TeamPage environmentId={EnvironmentId.make("desk")} threadId={ThreadId.make("lead")} />,
      );
    });
    return JSON.stringify(renderer.toJSON());
  };
  expect(await show()).not.toContain('"API cost"');
  state.usage = { perSubagent: [{ threadId: "chat:cheap", costUsd: 1.5, unpricedTokens: 0 }] };
  const page = await show();
  expect(page).toContain('"API cost"');
  expect(page).toContain("2 finished · $1.50");
  const texts = (name: string) =>
    renderer.root
      .findByProps({ "aria-label": `Open ${name}` })
      .findAllByType("span")
      .flatMap((span) => span.children.filter((child) => typeof child === "string"));
  expect(texts("cheap")).toContain("$1.50");
  expect(texts("elsewhere").some((text) => text.includes("$"))).toBe(false);
});

it("says that a subagent's silent command still runs, not only what it said before it", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.subagents = [finished("tests")];
  state.shells = [
    chat("tests", {
      status: "running",
      activityRunStatus: "running",
      activityRunStartedAt: at("11:00"),
      latestRunRequestedAt: at("11:00"),
      replyPreview: "I run all of them now.",
      currentStep: {
        itemType: "command_execution",
        detail: "npm run test:all",
        running: true,
        startedAt: at("11:00"),
      },
    }),
  ];
  await act(async () => {
    renderer = create(
      <TeamPage environmentId={EnvironmentId.make("desk")} threadId={ThreadId.make("lead")} />,
    );
  });
  expect(renderedText(renderer.toJSON())).toContain("Running a command");
});

it("shows a working chat's new words while its position and status stay the same", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const running = (replyPreview: string | null) =>
    chat("tests", {
      status: "running",
      activityRunStatus: "running",
      activityRunStartedAt: DateTime.nowUnsafe(),
      updatedAt: DateTime.nowUnsafe(),
      replyPreview,
    });
  state.subagents = [finished("tests")];
  // The list holds its rows steady as individual chats stream.
  state.shells = [running(null)];
  const page = () => (
    <TeamPage environmentId={EnvironmentId.make("desk")} threadId={ThreadId.make("lead")} />
  );
  await act(async () => {
    renderer = create(page());
  });
  expect(renderedText(renderer.toJSON())).toContain("Getting started");
  state.liveShell = running("Testing the fix");
  await act(async () => renderer.update(page()));
  expect(renderedText(renderer.toJSON())).toContain("Testing the fix");
  state.hidden = true;
  await act(async () => renderer.update(page()));
  expect(renderedText(renderer.toJSON())).not.toContain("Testing the fix");
});

it("keeps the keyboard on the same subagent when it finishes and reads its result", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  state.subagents = [finished("first"), { ...finished("second"), result: "Second result" }];
  const working = chat("second", {
    status: "running",
    activityRunStatus: "running",
    activityRunStartedAt: at("11:00"),
    latestRunRequestedAt: at("11:00"),
  });
  const draw = async (running: boolean) => {
    state.shells = [chat("first", {}), running ? working : chat("second", {})];
    await act(async () =>
      root.render(
        <TeamPage environmentId={EnvironmentId.make("desk")} threadId={ThreadId.make("lead")} />,
      ),
    );
  };
  try {
    await draw(true);
    const row = container.querySelector<HTMLButtonElement>('[aria-label="Running"] button')!;
    row.focus();
    expect(document.activeElement).toBe(row);
    await draw(false);
    const result = container.querySelector('[aria-label="Finished"] [aria-label="Open second"]')!;
    expect(document.activeElement).toBe(result);
    const description = document.getElementById(result.getAttribute("aria-describedby") ?? "");
    expect(description?.textContent).toContain("Second result");
    expect(container.querySelector("h2")?.textContent).toBe("Finished 2");

    const other = container.querySelector<HTMLButtonElement>('[aria-label="Open first"]')!;
    other.focus();
    await draw(true);
    expect(document.activeElement).toBe(other);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it("distinguishes stopped work from results after Stop all", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.subagents = [
    finished("done"),
    { ...finished("cancelled"), status: "cancelled", result: null },
    { ...finished("interrupted"), status: "interrupted", result: null },
    { ...finished("failed"), status: "failed", result: "No reply" },
  ];
  state.shells = [];
  await act(async () => {
    renderer = create(
      <TeamPage environmentId={EnvironmentId.make("desk")} threadId={ThreadId.make("lead")} />,
    );
  });
  expect(JSON.stringify(renderer.toJSON())).toContain("1 finished · 1 failed · 2 stopped");
  expect(groups()).toEqual({
    Failed: ["failed"],
    Stopped: ["cancelled", "interrupted"],
    Finished: ["done"],
  });
});

it("leaves deleted chats out of the Team results and the older count, keeping archived chats", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.subagents = ["gone", "archived", "kept"].map(finished);
  state.finished = ["gone earlier", "older"].map(finished);
  const deletedAt = at("10:20");
  state.shells = [
    ...["gone", "gone earlier"].map((id) => ({ ...chat(id, { deletedAt }), deletedAt })),
    chat("archived", { archivedAt: at("10:10") }),
  ];
  await act(async () => {
    renderer = create(
      <TeamPage environmentId={EnvironmentId.make("desk")} threadId={ThreadId.make("lead")} />,
    );
  });
  expect(groups()).toEqual({ Finished: ["archived", "kept"] });
  expect(renderedText(renderer.toJSON())).toContain("2 finished · 1 older");
  const open = renderer.root.findByProps({ "aria-label": "Open kept" });
  await act(async () => open.props.onClick());
  expect(state.navigate.mock.lastCall?.[0].state.subagentResults).toHaveLength(2);
});

it("skips a chat deleted before this window opened, even with the lead's report loaded", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.subagents = ["first", "deleted", "archived"].map(finished);
  state.shells = [];
  state.deleted.add("chat:deleted");
  state.finished = ["first", "archived"].map(finished);
  await act(async () => {
    renderer = create(
      <TeamPage environmentId={EnvironmentId.make("mac")} threadId={ThreadId.make("lead")} />,
    );
  });
  expect(groups()).toEqual({ Finished: ["first", "archived"] });
  const open = renderer.root.findByProps({ "aria-label": "Open first" });
  await act(async () => open.props.onClick());
  expect(
    state.navigate.mock.lastCall?.[0].state.subagentResults.map(
      (row: { threadId: string }) => row.threadId,
    ),
  ).toEqual(["chat:first", "chat:archived"]);
});

it("counts the subagents of turns that are not loaded, and shows them on request", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.subagents = ["newest"].map(finished);
  state.shells = [];
  const older = Array.from({ length: 1_000 }, (_, index) => finished(`old ${index}`));
  // One the chat came with too, one taken off by hand, one that ran on the other computer.
  state.finished = [
    finished("newest"),
    finished("taken off"),
    { ...finished("on tower"), remote: { environmentId: "tower" } },
    ...older,
  ];
  state.removed = new Set(["task:taken off"]);
  await act(async () => {
    renderer = create(
      <TeamPage environmentId={EnvironmentId.make("desk")} threadId={ThreadId.make("lead")} />,
    );
  });
  const words = () => renderedText(renderer.toJSON());
  expect(words()).toContain("1 finished · 1,001 older");
  expect(groups()).toEqual({ Finished: ["newest"] });
  const show = renderer.root
    .findAllByType("button")
    .find(
      (button) =>
        button.children.filter((child) => typeof child === "string").join("") ===
        "Show 1,001 older",
    );
  await act(async () => show!.props.onClick());
  expect(words()).toContain("1002 finished");
  expect(words()).not.toContain("older");
  expect(groups()["Finished"]).toHaveLength(1_002);
  expect(groups()["Finished"]).toContain("on tower");

  // Reading them failed: the page does not claim to be complete.
  state.finished = [];
  state.finishedRead = "failed";
  await act(async () => renderer.unmount());
  await act(async () => {
    renderer = create(
      <TeamPage environmentId={EnvironmentId.make("desk")} threadId={ThreadId.make("lead")} />,
    );
  });
  expect(words()).toContain("Could not load the older ones.");
});

it("shows a chat's subagents though its loaded turns started none", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.subagents = [];
  state.shells = [];
  state.finishedRead = "pending";
  const page = () => (
    <TeamPage environmentId={EnvironmentId.make("desk")} threadId={ThreadId.make("lead")} />
  );
  await act(async () => {
    renderer = create(page());
  });
  expect(JSON.stringify(renderer.toJSON())).toContain("Loading…");
  state.finished = [finished("long ago")];
  state.finishedRead = "settled";
  await act(async () => renderer.update(page()));
  expect(groups()).toEqual({ Finished: ["long ago"] });
});

it("restores the Team filter and open report on Back without revealing them in privacy mode", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  state.subagents = [finished("Review billing"), finished("Other")];
  const visit = async (key: string) => {
    state.teamKey = key;
    state.navigate.mockClear();
    await act(() =>
      root.render(
        <TeamPage environmentId={EnvironmentId.make("desk")} threadId={ThreadId.make("lead")} />,
      ),
    );
    return container.querySelector<HTMLInputElement>('input[type="search"]')!;
  };
  const change = (value: string) =>
    act(() => {
      const input = container.querySelector<HTMLInputElement>('input[type="search"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  try {
    await visit("list");
    await change("billing");
    const list = () => container.querySelector<HTMLElement>("[data-team-list]")!.parentElement!;
    const report = () => list().querySelector("details");
    await act(() => report()!.querySelector("summary")!.click());
    expect(report()!.open).toBe(true);
    list().scrollTop = 720;
    await act(() =>
      container.querySelector<HTMLButtonElement>('[aria-label="Open Review billing"]')!.click(),
    );
    expect(JSON.stringify(state.navigate.mock.lastCall?.[0]?.state ?? {})).not.toContain("billing");
    await act(() => root.render(null));
    expect((await visit("list")).value).toBe("billing");
    expect(list().scrollTop).toBe(720);
    expect(report()!.open).toBe(true);
    expect(report()!.textContent).toContain("The first answer");
    await act(() => report()!.querySelector("summary")!.click());
    await change("Other");
    await change("billing");
    expect(report()!.open).toBe(false);
    await act(() => root.render(null));
    state.hidden = true;
    expect((await visit("list")).value).toBe("");
    expect(report()).toBeNull();
    await act(() => root.render(null));
    state.hidden = false;
    expect((await visit("new")).value).toBe("");
    expect(list().scrollTop).toBe(0);
    expect(report()!.open).toBe(false);
  } finally {
    await act(() => root.unmount());
    container.remove();
  }
});

it("reads just the matching results in list order across computers, with one trip back", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  state.shells = [];
  state.subagents = [
    { ...finished("Review ongoing"), status: "running", completedAt: null, result: null },
    {
      ...finished("Review failed to start"),
      status: "failed",
      childThreadId: null,
    },
    { ...finished("Review first"), completedAt: at("10:20") },
    { ...finished("Other"), completedAt: at("10:19") },
    finished("Review last"),
  ];
  state.finished = [
    {
      ...finished("Review middle"),
      childThreadId: "middle",
      completedAt: at("10:18"),
      remote: { environmentId: "tower" },
    },
  ];
  const follow = async () => {
    const destination = state.navigate.mock.lastCall?.[0];
    await act(() =>
      root.render(<SubagentStepper key={destination.params.threadId} {...destination.params} />),
    );
    return destination;
  };
  const step = async (direction: string) => {
    const button = container.querySelector<HTMLButtonElement>(
      `button[aria-label^="${direction} result"]`,
    );
    expect(button).not.toBeNull();
    await act(() => button!.click());
    return follow();
  };
  try {
    await act(() =>
      root.render(
        <TeamPage environmentId={EnvironmentId.make("desk")} threadId={ThreadId.make("lead")} />,
      ),
    );
    const input = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "Review",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(() =>
      container.querySelector<HTMLButtonElement>('[aria-label="Open Review first"]')!.click(),
    );
    state.hidden = true;
    const first = await follow();
    expect(JSON.stringify(first.state ?? {})).not.toContain("Review middle");
    expect(container.textContent).toContain("1 of 3");
    expect(await step("Next")).toMatchObject({
      params: { environmentId: "tower", threadId: "middle" },
      replace: true,
    });
    expect((await step("Next")).params.threadId).toBe("chat:Review last");
    expect((await step("Next")).params).toEqual(first.params);
    expect((await step("Previous")).params.threadId).toBe("chat:Review last");
  } finally {
    await act(() => root.unmount());
    container.remove();
  }
});

it("searches live rows and older reports together without searching hidden names or replies", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const page = () => (
    <TeamPage environmentId={EnvironmentId.make("here")} threadId={ThreadId.make("lead")} />
  );
  state.computers = [
    { environmentId: "there", label: "Study", connection: { phase: "connected" } },
  ];
  state.subagents = [
    {
      ...finished("Queue"),
      status: "running",
      completedAt: null,
      progress: "Checking retry order",
      result: null,
    },
    {
      ...finished("Other"),
      result: "Codex process exited unexpectedly with code 42.\n\nReproduced on both builds.",
    },
  ];
  state.shells = [];
  state.finished = [
    {
      ...finished("Network"),
      remote: { environmentId: "there" },
      model: "gpt-5.4",
      result:
        "All checks passed.\n\n" +
        "Details. ".repeat(500) +
        "A **retry** on wake restored the file.",
    },
    { ...finished("Removed"), result: "retry" },
  ];
  state.removed = new Set(["task:Removed"]);
  try {
    await act(async () => root.render(page()));
    const input = container.querySelector<HTMLInputElement>('input[type="search"]');
    expect(input).toBeTruthy();
    const type = async (text: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          input,
          text,
        );
        input!.dispatchEvent(new Event("input", { bubbles: true }));
      });
    const rows = () =>
      Array.from(container.querySelectorAll("[data-team-row]"), (row) =>
        row.getAttribute("aria-label"),
      );
    expect(rows()).toEqual(["Open Queue", "Open Other"]);
    await type("42 reproduced");
    expect(rows()).toEqual(["Open Other"]);
    expect(container.textContent).toContain("code 42. Reproduced on both builds.");
    const scroll = container.querySelector<HTMLElement>("[data-team-list]")!.parentElement!;
    scroll.scrollTop = 800;
    await type("RETRY");
    expect(scroll.scrollTop).toBe(0);
    expect(rows()).toEqual(["Open Queue", "Open Network"]);
    expect(container.textContent).toContain("retry on wake restored the file");
    await type("study retry finished gpt");
    expect(rows()).toEqual(["Open Network"]);
    await act(async () =>
      input!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
    );
    expect(state.navigate).toHaveBeenCalledWith(
      expect.objectContaining({ params: { environmentId: "there", threadId: "chat:Network" } }),
    );

    state.hidden = true;
    await act(async () => root.render(page()));
    for (const word of ["retry", "Network", "Study"]) {
      await type(word);
      expect(rows()).toEqual([]);
      expect(container.textContent).toContain("No matching subagents");
    }
    await type("finished gpt");
    expect(rows()).toHaveLength(1);
    expect(container.textContent).not.toContain("restored the file");
    await act(async () =>
      input!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
    );
    expect(input!.value).toBe("");
    expect(rows()).toHaveLength(2);
    expect(container.textContent).toContain("Show 1 older");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it("reads matching reports in place and drops them when a chat resumes or privacy mode starts", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const report =
    "Checks passed.\n\nThe retry kept all queued messages.\n\n" +
    "Long details. ".repeat(30) +
    "End of report.";
  state.subagents = [
    { ...finished("Queue"), result: report },
    { ...finished("Empty"), result: "Child task completed without an assistant result." },
  ];
  state.shells = [];
  state.finished = [
    {
      ...finished("Remote"),
      result: "Old report.\n\nA retry fixed it.",
      remote: { environmentId: "there" },
    },
  ];
  const draw = () =>
    act(async () =>
      root.render(
        <TeamPage environmentId={EnvironmentId.make("desk")} threadId={ThreadId.make("lead")} />,
      ),
    );
  const toggle = async (title: string) => {
    const control = container.querySelector<HTMLElement>(`[aria-label="Report from ${title}"]`);
    expect(control).toBeTruthy();
    const changed = new Promise<void>((resolve) =>
      control!.closest("details")!.addEventListener("toggle", () => resolve(), { once: true }),
    );
    await act(async () => {
      control!.click();
      await changed;
    });
  };
  try {
    await draw();
    expect(container.querySelectorAll("summary")).toHaveLength(1);
    expect(container.textContent).not.toContain("End of report.");
    const input = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "retry",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await toggle("Queue");
    await toggle("Remote");
    expect(container.querySelector("details mark")?.textContent).toBe("retry");
    expect(container.textContent).toContain(report);
    expect(container.textContent).toContain("Old report.\n\nA retry fixed it.");
    expect(input.value).toBe("retry");
    expect(state.navigate).not.toHaveBeenCalled();
    await toggle("Queue");
    expect(container.textContent).not.toContain("End of report.");
    await toggle("Queue");
    state.shells = [chat("Queue", { status: "running", activityRunStatus: "running" })];
    await draw();
    expect(container.textContent).not.toContain("End of report.");
    expect(container.querySelectorAll("details[open]")).toHaveLength(1);
    state.hidden = true;
    await draw();
    expect(container.textContent).not.toContain("Old report.");
    expect(container.querySelector("summary")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it("keeps distant matches focusable and highlights their latest report when they come into view", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const watched = new Map<Element, () => void>();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private readonly notify: ResizeObserverCallback) {}
      observe(target: Element) {
        watched.set(target, () =>
          this.notify(
            [{ target, contentRect: { width: 600, height: 44 } } as ResizeObserverEntry],
            this as unknown as ResizeObserver,
          ),
        );
      }
      disconnect() {
        watched.clear();
      }
      unobserve(target: Element) {
        watched.delete(target);
      }
    },
  );
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  state.shells = [];
  const agents = Array.from({ length: 150 }, (_, index) => finished(`Task ${index}`));
  state.subagents = agents;
  const draw = () =>
    root.render(
      <TeamPage environmentId={EnvironmentId.make("desk")} threadId={ThreadId.make("lead")} />,
    );
  try {
    await act(async () => draw());
    const input = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "answer",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const last = container.querySelector<HTMLButtonElement>('[aria-label="Open Task 149"]')!;
    expect(container.querySelectorAll("[data-team-row]")).toHaveLength(150);
    expect(last.querySelector("mark")).toBeNull();
    last.focus();
    state.subagents = [
      ...agents.slice(0, -1),
      { ...finished("Task 149"), result: "Updated answer" },
    ];
    await act(async () => draw());
    const description = () =>
      document.getElementById(last.getAttribute("aria-describedby")!)?.textContent;
    expect(description()).toContain("Updated answer");
    await act(async () => watched.get(last)!());
    expect(document.activeElement).toBe(last);
    expect(description()).toContain("Updated answer");
    expect(last.querySelector("mark")?.textContent).toBe("answer");
    expect(watched.has(last)).toBe(false);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
  expect(watched.size).toBe(0);
});
