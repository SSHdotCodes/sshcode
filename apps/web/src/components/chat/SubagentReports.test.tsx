// @vitest-environment jsdom
import {
  EnvironmentId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const taskIds = Array.from({ length: 9 }, (_, index) => NodeId.make(`task-${index}`));
const thread = {
  projection: {
    subagents: taskIds.map((id) => ({
      id,
      title: `Job ${id}`,
      status: "completed",
      origin: "app_owned",
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      childThreadId: ThreadId.make(`chat-${id}`),
      result: "Done.",
      progress: null,
      remote: undefined as { environmentId: EnvironmentId } | undefined,
      startedAt: null,
      completedAt: null,
      updatedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
    })),
  },
};
const computers = new Map<string, unknown>();
let providerStatuses: ServerProvider[] = [];
const linkedChats = new Map<string, { source: Record<string, unknown> }>();
const names = vi.hoisted(() => ({ hidden: false }));
vi.mock("~/hooks/usePrivacyMode", () => ({
  usePrivacyMode: () => names.hidden,
  usePrivacyLabel: () => (kind: string, identity: string, label: string) =>
    names.hidden ? `${kind} (${identity})` : label,
}));
vi.mock("@effect/atom-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@effect/atom-react")>()),
  useAtomValue: (_atom: unknown, select?: (value: typeof thread) => unknown) =>
    select ? select(thread) : null,
}));
vi.mock("../../state/entities", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/entities")>()),
  useThreadShell: () => null,
  useLinkedThreadShell: (ref: { environmentId: string; threadId: string } | null) =>
    linkedChats.get(`${ref?.environmentId}:${ref?.threadId}`) ?? null,
  useProject: () => null,
  useChildThreadInputs: () => [],
}));
vi.mock("../../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/environments")>()),
  useEnvironment: (environmentId: string | null) => computers.get(environmentId ?? "") ?? null,
}));
vi.mock("../../browser/useOpenLink", () => ({ useOpenLink: () => () => {} }));
vi.mock("../settings/agentsExtensions", () => ({ AGENTS_SETTINGS_EXTENSIONS: [] }));
vi.mock("./SubagentGradeBadge", () => ({ SubagentGradeBadge: () => null }));

import { SubagentNotificationLink, SubagentReports, V2LifecycleRow } from "./V2LifecycleRow";

let root: Root;
let container: HTMLDivElement;
const expandedEntries = new Set<string>();
const onExpand = vi.fn();
const openReport = vi.fn();
const show = () =>
  act(() =>
    root.render(
      <SubagentReports
        parentRef={{ environmentId: EnvironmentId.make("desk"), threadId: ThreadId.make("lead") }}
        taskIds={taskIds}
        providerStatuses={providerStatuses}
        onOpenThread={openReport}
        fallback={null}
        entryId="wake"
        expandedEntries={expandedEntries}
        onExpand={onExpand}
      />,
    ),
  );
const rows = () => container.querySelectorAll("[data-subagent-team-row]").length;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  linkedChats.clear();
  computers.clear();
  names.hidden = false;
  providerStatuses = [];
  await act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("holds the chat's place as the rest opens, and keeps them open after scrolling away", async () => {
  await show();
  expect(rows()).toBe(6);
  const more = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Show 3 more",
  )!;
  await act(() => more.click());
  expect(rows()).toBe(9);
  expect(onExpand).toHaveBeenCalledTimes(1);

  // The list drops rows that scroll out of view and draws them again later.
  await act(() => root.render(null));
  await show();
  expect(rows()).toBe(9);
});

it("includes folded reports in the result order, failures first, skipping chats already at work again", async () => {
  const original = thread.projection.subagents;
  thread.projection.subagents = original.map((agent, i) => ({
    ...agent,
    status: i === 8 ? "failed" : i === 1 ? "running" : "completed",
    remote: i === 2 ? { environmentId: EnvironmentId.make("tower") } : undefined,
  }));
  try {
    expandedEntries.clear();
    await show();
    expect(rows()).toBe(6);
    await act(() =>
      container.querySelector<HTMLButtonElement>("[data-subagent-team-row] button")!.click(),
    );
    expect(openReport.mock.lastCall).toEqual([
      "chat-task-8",
      [8, 0, 2, 3, 4, 5, 6, 7].map((i) => ({
        environmentId: i === 2 ? "tower" : "desk",
        threadId: `chat-task-${i}`,
      })),
    ]);
  } finally {
    thread.projection.subagents = original;
  }
});

it("names the account of a subagent on another computer as that computer calls it", async () => {
  // Bug covered: both computers can have an account with the same id. The card in the chat named
  // this computer's, and the list beside the chat the right one.
  const accounts = (displayName: string) =>
    ["codex", "codex-two"].map((instanceId, index) => ({
      instanceId,
      driver: "codex",
      displayName: index === 0 ? displayName : "Second",
      accentColor: "#336699",
      enabled: true,
      models: [],
    }));
  computers.set("tower", {
    label: "Tower",
    connection: { phase: "connected" },
    serverConfig: { providers: accounts("Tower account") },
  });
  providerStatuses = accounts("Desk account") as unknown as ServerProvider[];
  const subagent = thread.projection.subagents[0]!;
  subagent.remote = { environmentId: EnvironmentId.make("tower") };
  await show();
  const trigger = container.querySelector("[data-subagent-team-row] [data-slot=tooltip-trigger]")!;
  vi.useFakeTimers();
  try {
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      trigger.dispatchEvent(new MouseEvent("mouseenter"));
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(document.body.textContent).toContain("Tower account");
    expect(document.body.textContent).not.toContain("Desk account");
  } finally {
    vi.useRealTimers();
    subagent.remote = undefined;
  }
});

it("reads the chat of a subagent on another computer from there for its hover card", async () => {
  linkedChats.set("tower:chat-task-0", { source: { title: "Renamed job" } });
  const subagent = thread.projection.subagents[0]!;
  subagent.remote = { environmentId: EnvironmentId.make("tower") };
  await show();
  const trigger = container.querySelector("[data-subagent-team-row] [data-slot=tooltip-trigger]")!;
  vi.useFakeTimers();
  try {
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      trigger.dispatchEvent(new MouseEvent("mouseenter"));
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(document.body.textContent).toContain("Renamed job");
  } finally {
    vi.useRealTimers();
    subagent.remote = undefined;
  }
});

it("shows no real name of a computer or a chat while names are hidden", async () => {
  // Bug covered: the lines and cards in a chat kept the real names that the sidebar and the list
  // beside the chat hide.
  computers.set("tower", {
    environmentId: "tower",
    label: "Dana's Tower",
    connection: { phase: "connected" },
  });
  const subagent = thread.projection.subagents[0]!;
  subagent.remote = { environmentId: EnvironmentId.make("tower") };
  try {
    await show();
    expect(container.textContent).toContain("Dana's Tower");
    names.hidden = true;
    await show();
    expect(container.textContent).not.toContain("Dana's Tower");
    expect(container.textContent).toContain("Computer (tower)");
    expect(container.textContent).not.toContain("Job task-0");
    expect(container.textContent).toContain("Chat (chat-task-0)");
  } finally {
    subagent.remote = undefined;
  }
});

it("keeps saying what a subagent reported then, once it works again", async () => {
  // Bug covered: the line of an earlier report showed the working mark and a running clock beside
  // the word "Finished" as soon as its subagent got another message.
  const subagent = thread.projection.subagents[0]!;
  const settled = { status: subagent.status, startedAt: subagent.startedAt };
  Object.assign(subagent, { status: "running", startedAt: DateTime.nowUnsafe() });
  try {
    await act(() =>
      root.render(
        <SubagentNotificationLink
          parentRef={{ environmentId: EnvironmentId.make("desk"), threadId: ThreadId.make("lead") }}
          childThreadId={subagent.childThreadId}
          source={{ kind: "delegated_task", taskIds: [subagent.id] }}
          outcome="completed"
          createdAt="2026-01-01T15:41:00.000Z"
          timestampFormat="24-hour"
          providerStatuses={[]}
          onOpenThread={() => {}}
          repeatsCard
          fallback={null}
        />,
      ),
    );
    const row = container.querySelector("[data-subagent-team-row]")!;
    expect(row.querySelector("[aria-description]")?.getAttribute("aria-description")).toBe(
      "Finished",
    );
    expect(row.querySelector(".bg-info")).toBeNull();
    expect(row.querySelector(".bg-success")).not.toBeNull();
    expect(row.textContent).toContain(":41");
    expect(row.textContent).not.toMatch(/\d+s$/u);
  } finally {
    Object.assign(subagent, settled);
  }
});

it.each(["card", "line"] as const)(
  "stops the clock of a subagent whose computer went away (%s)",
  async (layout) => {
    const subagent = thread.projection.subagents[0]!;
    const before = { ...subagent };
    Object.assign(subagent, {
      status: "running",
      progress: "Writing a test.",
      result: null,
      startedAt: DateTime.makeUnsafe(Date.now() - 65_000),
      remote: { environmentId: EnvironmentId.make("tower") },
    });
    const showCard = (phase: string) => {
      computers.set("tower", { environmentId: "tower", label: "Tower", connection: { phase } });
      return act(() =>
        root.render(
          <V2LifecycleRow
            key={phase}
            item={
              { ...subagent, type: "subagent", subagentId: subagent.id, threadId: "lead" } as never
            }
            subagentLayout={layout}
            environmentId={EnvironmentId.make("desk")}
            createdAt="2026-01-01T00:00:00.000Z"
            timestampFormat="24-hour"
            providerStatuses={[]}
            runs={[]}
            onOpenThread={() => {}}
          />,
        ),
      );
    };
    try {
      await showCard("connected");
      expect(container.textContent).toContain("1m");
      expect(container.querySelector(".bg-info")).not.toBeNull();
      await showCard("reconnecting");
      expect(container.textContent).toContain("Reconnecting");
      expect(container.textContent).not.toContain("1m");
      expect(container.textContent).not.toContain("Running");
      expect(container.querySelector(".bg-info")).toBeNull();
    } finally {
      Object.assign(subagent, before);
    }
  },
);

it("shows the report of a research subagent that rests", async () => {
  const subagent = thread.projection.subagents[0]!;
  const before = { ...subagent };
  Object.assign(subagent, {
    role: "research",
    status: "idle",
    result: "Tea came to Europe by ship, says [a history](https://tea.example/history).",
  });
  try {
    await act(() =>
      root.render(
        <V2LifecycleRow
          item={
            { ...subagent, type: "subagent", subagentId: subagent.id, threadId: "lead" } as never
          }
          environmentId={EnvironmentId.make("desk")}
          createdAt="2026-01-01T00:00:00.000Z"
          timestampFormat="24-hour"
          providerStatuses={[]}
          runs={[]}
          onOpenThread={() => {}}
        />,
      ),
    );
    expect(container.querySelector("[data-research]")!.textContent).toContain(
      "Tea came to Europe by ship",
    );
    expect(container.querySelector("a")!.href).toBe("https://tea.example/history");
  } finally {
    Object.assign(subagent, before, { role: undefined });
  }
});
