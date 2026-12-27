// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vite-plus/test";

import { Route } from "../../routes/_chat.board";

const state = vi.hoisted(() => ({ loaded: false, privacy: false, threads: [] as unknown[] }));

vi.mock("../../state/entities", () => ({
  useAllEnvironmentShellsBootstrapped: () => state.loaded,
  useServerConfigs: () =>
    new Map([["mac", { environment: { capabilities: { threadSnooze: true } }, providers: [] }]]),
  useThreadShells: () => state.threads,
}));
vi.mock("../../state/environments", () => ({
  usePrimaryEnvironmentId: () => "mac",
  useEnvironments: () => ({ environments: [{ environmentId: "mac", label: "Mac" }] }),
}));
vi.mock("../workflows/WorkflowRunChatsTracker", () => ({
  useHiddenWorkflowChatKeys: () => new Set(),
  withoutWorkflowRunChats: (threads: unknown) => threads,
}));
vi.mock("../../hooks/usePrivacyMode", async () => {
  const { privacyLabel } = await import("@t3tools/client-runtime/privacy");
  return {
    usePrivacyMode: () => state.privacy,
    usePrivacyLabel: () => (kind: Parameters<typeof privacyLabel>[1], id: string, label: string) =>
      privacyLabel(state.privacy, kind, id, label),
  };
});
vi.mock("../../hooks/useSettings", () => ({ useClientSettings: () => false }));
vi.mock("../chat/NewChatDashboard", () => ({ NewChatBackdrop: () => null }));
vi.mock("../WorkspacePageHeader", () => ({
  WorkspacePageHeader: (props: { children: ReactNode }) => <header>{props.children}</header>,
}));
vi.mock("../ui/sidebar", () => ({
  SidebarInset: (props: { children: ReactNode }) => <main>{props.children}</main>,
}));

let root: Root;
let container: HTMLDivElement;
const render = () => {
  const BoardPage = Route.options.component!;
  return act(async () => root.render(<BoardPage key={JSON.stringify(state)} />));
};

// The route splits its page into a chunk of its own, which is slow to build the first time.
beforeAll(async () => {
  await (Route.options.component as { preload?: () => Promise<unknown> }).preload?.();
}, 120_000);
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.assign(state, { loaded: true, privacy: false, threads: [] });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("says that there are no chats only once every computer's chats have arrived", async () => {
  state.loaded = false;
  await render();
  expect(container.textContent).not.toContain("No chats yet");

  state.loaded = true;
  await render();
  expect(container.textContent).toContain("No chats yet");
});

const thread = (id: string, fields: Record<string, unknown>) => ({
  environmentId: "mac",
  id,
  title: id,
  projectId: "project",
  status: "completed",
  createdAt: "2026-12-24T10:00:00.000Z",
  updatedAt: "2026-12-24T10:00:00.000Z",
  modelSelection: { instanceId: "codex", model: "gpt" },
  lineage: { rootThreadId: id, relationshipToParent: null, parentThreadId: null },
  runtime: null,
  source: {},
  latestRun: null,
  pinnedAt: null,
  archivedAt: null,
  ...fields,
});

it("says that every chat is snoozed instead of that there is none", async () => {
  const snoozed = {
    snoozedUntil: "2100-01-01T00:00:00.000Z",
    snoozedAt: "2026-12-24T10:00:00.000Z",
  };
  state.threads = [thread("later", snoozed)];
  await render();
  expect(container.textContent).toContain("All chats are snoozed");
  expect(container.textContent).not.toContain("No chats yet");
});

it("counts one chat that needs you as one", async () => {
  state.threads = [thread("one", { hasPendingApprovals: true })];
  await render();
  expect(container.querySelector("header")!.textContent).toContain("1 needs you · 0 working");
});

it("names a chat by its stand-in everywhere while names are hidden", async () => {
  state.threads = [thread("chat-1", { title: "Buy the secret island" })];
  await render();
  expect(container.innerHTML).toContain("Buy the secret island");

  state.privacy = true;
  await render();
  const box = container.querySelector("li button")!;
  expect(container.innerHTML).not.toContain("secret island");
  expect(box.getAttribute("aria-label")).toMatch(/^Chat \w+$/);
  expect(box.textContent).toContain(box.getAttribute("aria-label"));
});

it("keeps the activity without repeating private names from a stage or request", async () => {
  state.threads = [
    thread("progress", {
      runtime: { status: "running" },
      source: {
        latestRequest: "Build a map of the island",
        liveProgress: { stages: [{ title: "Map the island", status: "active" }] },
      },
    }),
  ];
  await render();
  expect(container.textContent).toContain("Map the island");
  expect(container.textContent).toContain("Build a map of the island");
  state.privacy = true;
  await render();
  expect(container.innerHTML).not.toContain("island");
  expect(container.textContent).toContain("Thinking");
});
