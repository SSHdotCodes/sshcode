// @vitest-environment jsdom
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const answers = vi.hoisted(() => new Map<string, unknown>());
const privacy = vi.hoisted(() => ({ hidden: false }));
vi.mock("../../hooks/usePrivacyMode", () => ({ usePrivacyMode: () => privacy.hidden }));
vi.mock("../../state/environments", async (original) => ({
  ...(await original<typeof import("../../state/environments")>()),
  useEnvironment: (id: string) => ({ label: id === "here" ? "Desk" : "Studio" }),
}));
vi.mock("../../state/entities", async (original) => ({
  ...(await original<typeof import("../../state/entities")>()),
  useProjects: () => [
    { environmentId: "away", id: "app", title: "Other checkout" },
    { environmentId: "here", id: "app", title: "Billing app" },
  ],
  useServerConfigs: () =>
    new Map([["here", { environment: { capabilities: { threadCatchUp: true } } }]]),
}));
vi.mock("../../state/session", async (original) => ({
  ...(await original<typeof import("../../state/session")>()),
  useEnvironmentScope: (id: string) => id !== "read-only",
}));
vi.mock("../../state/server", async () => ({
  environmentServerConfigsAtom: (await import("effect/reactivity")).Atom.make(new Map()),
  serverEnvironment: { threadCatchUp: (query: { input: { through: string } }) => query.input },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (input: { through: string } | null) => ({
    data: (input && answers.get(input.through)) ?? null,
  }),
}));
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  useNavigate: () => () => undefined,
}));

import { OverviewDigestSection, OverviewStuckChat } from "./OverviewDigestSections";

it.each(["failed", "no-progress"] as const)(
  "only lets devices with control act on a %s chat",
  async (kind) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    const root = createRoot(host);
    const show = (id: string) =>
      act(async () =>
        root.render(
          <OverviewStuckChat
            namesComputers={false}
            row={{
              kind,
              detail: "Check this",
              at: 1,
              environmentId: EnvironmentId.make(id),
              shell: {
                id: ThreadId.make("chat"),
                title: "Build",
                activeRunId: kind === "failed" ? null : "run",
              } as never,
            }}
          />,
        ),
      );
    const enabled = () =>
      [...host.querySelectorAll("button")].filter((b) => !b.disabled).map((b) => b.textContent);
    try {
      await show("read-only");
      expect(enabled()).toEqual(["Open"]);
      await show("here");
      expect(enabled()).toContain(kind === "failed" ? "Try again" : "Stop");
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  },
);

it("tells same-named chats apart on two computers without expanding their updates", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const rows = Array.from({ length: 8 }, (_, index) => ({
    environmentId: EnvironmentId.make(index % 2 ? "away" : "here"),
    at: 1,
    detail: null,
    shell: {
      id: ThreadId.make("chat-" + Math.floor(index / 2)),
      title: "Check export",
      activeRunId: "run",
    } as never,
  }));
  const show = (namesComputers: boolean) =>
    act(async () =>
      root.render(
        <OverviewDigestSection
          title="In progress"
          rows={rows}
          now={100}
          since={null}
          opened={0}
          namesComputers={namesComputers}
        />,
      ),
    );
  try {
    await show(true);
    const chats = container.querySelectorAll("li");
    expect(chats).toHaveLength(8);
    expect(chats[0]?.textContent).toContain("Desk");
    expect(chats[1]?.textContent).toContain("Studio");
    privacy.hidden = true;
    await show(true);
    expect(container.textContent).not.toContain("Desk");
    expect(container.textContent).not.toContain("Studio");
    expect(container.textContent).toContain("Computer ");
    privacy.hidden = false;
    await show(false);
    expect(container.textContent).not.toContain("Desk");
  } finally {
    privacy.hidden = false;
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("keeps a row's history while coming back to the window asks for it again", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const start = Date.parse("2026-12-24T15:00:00.000Z");
  const time = (minutes: number) => start + minutes * 60_000;
  const iso = (minutes: number) => new Date(time(minutes)).toISOString();
  const rowAsked = (minutes: number) => ({
    environmentId: EnvironmentId.make("here"),
    at: time(10),
    detail: null,
    shell: {
      id: ThreadId.make("chat"),
      title: "Fix the login",
      projectId: "app",
      lineage: { rootThreadId: "chat", parentThreadId: null, relationshipToParent: null },
      latestUserMessageAt: DateTime.makeUnsafe(time(minutes)),
      latestRunCompletedAt: null,
      activeRunId: "run",
      replyPreview: null,
      latestVisibleMessage: null,
    } as never,
  });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const show = (opened: number, asked = 0) =>
    act(async () =>
      root.render(
        <OverviewDigestSection
          title="In progress"
          rows={[rowAsked(asked)]}
          now={time(opened)}
          since={null}
          opened={time(opened)}
          namesComputers={false}
        />,
      ),
    );
  try {
    answers.set(iso(20), {
      current: null,
      updates: [
        { text: "The form works now", at: iso(15) },
        { text: "Found the broken check", at: iso(12) },
      ],
    });
    await show(20);
    expect(container.textContent).toContain("Billing app");
    expect(container.textContent).not.toContain("Other checkout");
    privacy.hidden = true;
    await show(20);
    expect(container.textContent).not.toContain("Billing app");
    expect(container.textContent).not.toContain("The form works now");
    privacy.hidden = false;
    await show(20);
    expect(container.textContent).toContain("The form works now");
    expect(container.textContent).toContain("History");

    await show(25);
    expect(container.textContent).toContain("The form works now");
    expect(container.textContent).toContain("History");

    // What an earlier request got is no answer to a new one.
    await show(30, 28);
    expect(container.textContent).not.toContain("The form works now");
  } finally {
    privacy.hidden = false;
    answers.clear();
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
