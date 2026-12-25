// @vitest-environment jsdom
import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { Atom, AtomRegistry } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { makeThreadFixture } from "../test-fixtures";
import { useThreadBootstrap, useThreadShellPart } from "./entities";
import { environmentThreadShells } from "./threads";

const checkout = (thread: EnvironmentThreadShell) => ({ id: thread.id, branch: thread.branch });

it("redraws the reader of a chat's branch for a new branch, not for the chat's progress", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const thread = { ...makeThreadFixture(), branch: "main" };
  const ref = { environmentId: thread.environmentId, threadId: thread.id };
  const row = Atom.make<EnvironmentThreadShell | null>(thread);
  using _row = vi.spyOn(environmentThreadShells, "threadShellAtom").mockReturnValue(row);
  const registry = AtomRegistry.make();
  const node = document.createElement("div");
  const root = createRoot(node);
  let draws = 0;
  function Branch() {
    draws++;
    // A new ref object on every draw, as most callers pass.
    return useThreadShellPart({ ...ref }, checkout)?.branch ?? "none";
  }
  try {
    act(() =>
      root.render(
        <RegistryContext value={registry}>
          <Branch />
        </RegistryContext>,
      ),
    );
    expect(node.textContent).toBe("main");
    const before = draws;
    act(() => registry.set(row, { ...thread, itemCount: thread.itemCount + 1 }));
    expect(draws).toBe(before);
    act(() => registry.set(row, { ...thread, branch: "fix" }));
    expect(node.textContent).toBe("fix");
    act(() => registry.set(row, null));
    expect(node.textContent).toBe("none");
  } finally {
    act(() => root.unmount());
    registry.dispose();
    vi.unstubAllGlobals();
  }
});

it("redraws the open chat for what happens to it, not for each step of a working agent", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const base = makeThreadFixture();
  const at = (updatedAt: string, itemCount: number, status: "running" | "completed") => ({
    ...base,
    updatedAt,
    itemCount,
    runtime: {
      status,
      activeRunId: null,
      providerInstanceId: base.providerInstanceId,
      providerName: null,
      lastError: null,
      updatedAt,
    },
    source: { ...base.source, itemCount, replyPreview: `Step ${itemCount}` },
  });
  const row = Atom.make<EnvironmentThreadShell | null>(at("10:00", 1, "running"));
  using _row = vi.spyOn(environmentThreadShells, "threadShellAtom").mockReturnValue(row);
  const registry = AtomRegistry.make();
  const node = document.createElement("div");
  const root = createRoot(node);
  let draws = 0;
  function OpenChat() {
    draws++;
    const { shell } = useThreadBootstrap(
      { environmentId: base.environmentId, threadId: base.id },
      { waitForShell: true },
    );
    return `${shell?.title} ${shell?.itemCount} ${shell?.updatedAt}`;
  }
  const show = (next: EnvironmentThreadShell) => act(() => registry.set(row, next));
  try {
    act(() =>
      root.render(
        <RegistryContext value={registry}>
          <OpenChat />
        </RegistryContext>,
      ),
    );
    const before = draws;
    show(at("10:01", 2, "running"));
    show(at("10:02", 3, "running"));
    expect(draws).toBe(before);
    show({ ...at("10:03", 4, "running"), title: "Renamed" });
    expect(node.textContent).toBe("Renamed 4 10:03");
    // A chat at rest is always exact.
    show(at("10:04", 5, "completed"));
    show(at("10:05", 5, "completed"));
    expect(node.textContent).toBe(`${base.title} 5 10:05`);
  } finally {
    act(() => root.unmount());
    registry.dispose();
    vi.unstubAllGlobals();
  }
});
