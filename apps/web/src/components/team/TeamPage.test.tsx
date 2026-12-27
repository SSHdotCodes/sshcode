// @vitest-environment jsdom
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  subagents: [] as unknown[],
  shells: [] as unknown[],
  removed: new Set<string>(),
  finished: [] as unknown[],
  finishedRead: "settled" as string,
  readAgain: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => () => {} }));
vi.mock("../../hooks/usePrivacyMode", () => ({ usePrivacyMode: () => false }));
vi.mock("../../state/entities", () => ({
  useThreadShell: () => ({ title: "Lead" }),
  useThreadProjectionPart: (_ref: unknown, select: (projection: unknown) => unknown) =>
    select({ subagents: state.subagents }),
  useChildThreadInputs: () => [],
  useServerConfigs: () => new Map(),
  useThreadStatus: () => "live",
}));
vi.mock("../../state/environments", () => ({ useEnvironments: () => ({ environments: [] }) }));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({ data: null, refresh: () => {}, isPending: false }),
}));
vi.mock("../../state/relatedThreadShells", () => ({ useRelatedThreadShells: () => state.shells }));
vi.mock("../../state/server", () => ({ serverEnvironment: { needsYou: () => null } }));
vi.mock("../../state/subagentStart", () => ({
  useRemovedSubagents: () => ({ removed: state.removed, remove: () => {} }),
}));
vi.mock("../../state/threads", () => ({
  useThreadFamily: () => {},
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

let renderer: ReactTestRenderer;

afterEach(async () => {
  await act(async () => renderer?.unmount());
  vi.unstubAllGlobals();
  state.removed = new Set();
  state.finished = [];
  state.finishedRead = "settled";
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
  environmentId: "mac",
  id: `chat:${id}`,
  title: id,
  source: {
    status: "completed",
    activityRunStatus: null,
    latestRunRequestedAt: at("10:00"),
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
      <TeamPage environmentId={EnvironmentId.make("mac")} threadId={ThreadId.make("lead")} />,
    );
  });
  expect(groups()).toEqual({
    Running: ["more work", "tries again"],
    Paused: ["limited"],
    Finished: ["done"],
  });
  expect(JSON.stringify(renderer.toJSON())).toContain("2 running · 1 paused · 1 finished");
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
        <TeamPage environmentId={EnvironmentId.make("mac")} threadId={ThreadId.make("lead")} />,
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
      <TeamPage environmentId={EnvironmentId.make("mac")} threadId={ThreadId.make("lead")} />,
    );
  });
  expect(JSON.stringify(renderer.toJSON())).toContain("1 finished · 1 failed · 2 stopped");
  expect(groups()).toEqual({
    Failed: ["failed"],
    Stopped: ["cancelled", "interrupted"],
    Finished: ["done"],
  });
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
      <TeamPage environmentId={EnvironmentId.make("mac")} threadId={ThreadId.make("lead")} />,
    );
  });
  const words = () => JSON.stringify(renderer.toJSON());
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
  expect(groups()["Finished"]).toContain("on tower");

  // Reading them failed: the page does not claim to be complete.
  state.finished = [];
  state.finishedRead = "failed";
  await act(async () => renderer.unmount());
  await act(async () => {
    renderer = create(
      <TeamPage environmentId={EnvironmentId.make("mac")} threadId={ThreadId.make("lead")} />,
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
    <TeamPage environmentId={EnvironmentId.make("mac")} threadId={ThreadId.make("lead")} />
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
