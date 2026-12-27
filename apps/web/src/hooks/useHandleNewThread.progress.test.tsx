// @vitest-environment jsdom
import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { ProjectId, RunId } from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { useCommandPaletteThreadShells } from "../state/entities";
import { environmentThreadShells } from "../state/threads";
import { makeThreadFixture } from "../test-fixtures";
import { useHandleNewThread } from "./useHandleNewThread";

const base = makeThreadFixture();
vi.mock("@tanstack/react-router", async (load) => ({
  ...(await load<object>()),
  useParams: () => ({
    kind: "server",
    threadRef: { environmentId: base.environmentId, threadId: base.id },
  }),
  useRouter: () => ({}),
}));

it("keeps the new chat target and command results still during progress, but follows status, moves and sort time", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const runId = RunId.make("active");
  const thread = makeThreadFixture({
    latestUserMessageAt: base.createdAt,
    runtime: {
      status: "running",
      activeRunId: runId,
      providerInstanceId: base.providerInstanceId,
      providerName: null,
      lastError: null,
      updatedAt: base.createdAt,
    },
    latestRun: {
      status: "running",
      runId,
      requestedAt: base.createdAt,
      startedAt: base.createdAt,
      completedAt: null,
      assistantMessageId: null,
    },
  });
  const row = Atom.make<EnvironmentThreadShell>(thread);
  using _row = vi.spyOn(environmentThreadShells, "threadShellAtom").mockReturnValue(row);
  const { threadShellsAtom } = environmentThreadShells;
  const registry = AtomRegistry.make();
  const node = document.createElement("div");
  const root = createRoot(node);
  let draws = 0;
  function Commands() {
    draws++;
    const { activeThread } = useHandleNewThread();
    const [match] = useCommandPaletteThreadShells();
    return [
      activeThread?.projectId,
      match?.title,
      match?.hasPendingApprovals ? "approval" : "",
      match?.latestUserMessageAt ?? match?.updatedAt,
    ].join(" ");
  }
  const show = (next: EnvironmentThreadShell) => act(() => registry.set(row, next));
  try {
    Object.assign(environmentThreadShells, {
      threadShellsAtom: Atom.map(row, (current) => [current]),
    });
    act(() =>
      root.render(
        <RegistryContext value={registry}>
          <Commands />
        </RegistryContext>,
      ),
    );
    expect(node.textContent).toContain(base.projectId);
    const before = draws;
    const progress = {
      ...thread,
      updatedAt: "2026-12-24T10:00:00Z",
      source: { ...thread.source, replyPreview: "Reading" },
    };
    show(progress);
    expect(draws).toBe(before);
    show({ ...progress, hasPendingApprovals: true });
    expect(node.textContent).toContain("approval");
    show({ ...progress, projectId: ProjectId.make("other"), title: "Renamed" });
    expect(node.textContent).toContain("other Renamed");
    // Without a user message, the sort falls back to the update itself.
    show({ ...progress, latestUserMessageAt: null });
    show({ ...progress, latestUserMessageAt: null, updatedAt: "2026-12-24T10:01:00Z" });
    expect(node.textContent).toContain("10:01");
  } finally {
    act(() => root.unmount());
    registry.dispose();
    Object.assign(environmentThreadShells, { threadShellsAtom });
    vi.unstubAllGlobals();
  }
});
