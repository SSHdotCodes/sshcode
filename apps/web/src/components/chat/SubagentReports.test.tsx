// @vitest-environment jsdom
import {
  EnvironmentId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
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
      startedAt: null,
      completedAt: null,
      updatedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
    })),
  },
};
vi.mock("@effect/atom-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@effect/atom-react")>()),
  useAtomValue: (_atom: unknown, select?: (value: typeof thread) => unknown) =>
    select ? select(thread) : null,
}));
vi.mock("../../state/entities", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/entities")>()),
  useThreadShell: () => null,
  useProject: () => null,
  useChildThreadInputs: () => [],
}));
vi.mock("../../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/environments")>()),
  useEnvironment: () => null,
}));
vi.mock("../../browser/useOpenLink", () => ({ useOpenLink: () => () => {} }));
vi.mock("../settings/agentsExtensions", () => ({ AGENTS_SETTINGS_EXTENSIONS: [] }));
vi.mock("./SubagentGradeBadge", () => ({ SubagentGradeBadge: () => null }));

import { SubagentReports } from "./V2LifecycleRow";

let root: Root;
let container: HTMLDivElement;
const expandedEntries = new Set<string>();
const onExpand = vi.fn();
const show = () =>
  act(() =>
    root.render(
      <SubagentReports
        parentRef={{ environmentId: EnvironmentId.make("home"), threadId: ThreadId.make("lead") }}
        taskIds={taskIds}
        providerStatuses={[]}
        onOpenThread={() => {}}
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
