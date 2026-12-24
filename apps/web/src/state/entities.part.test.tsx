// @vitest-environment jsdom
import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { Atom, AtomRegistry } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { makeThreadFixture } from "../test-fixtures";
import { useThreadShellPart } from "./entities";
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
