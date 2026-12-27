// @vitest-environment jsdom
import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import * as entities from "../state/entities";
import { environmentThreadShells } from "../state/threads";
import { makeThreadFixture } from "../test-fixtures";
import { useSidebarProjectGroups } from "./useSidebarProjectGroups";

it("redraws the project list when chats reorder it and skips progress that leaves it in place", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const chat = (name: string, hour: number) =>
    makeThreadFixture({
      id: ThreadId.make(name),
      projectId: ProjectId.make(name),
      latestUserMessageAt: `2026-01-05T0${hour}:00:00.000Z`,
    });
  const first = chat("first", 1);
  const second = chat("second", 2);
  const projects = [first, second].map(({ projectId, environmentId, createdAt, updatedAt }) => ({
    id: projectId,
    title: String(projectId),
    workspaceRoot: "/projects/" + projectId,
    environmentId,
    createdAt,
    updatedAt,
    defaultModelSelection: null,
    repositoryIdentity: null,
    scripts: [],
  }));
  using _projects = vi.spyOn(entities, "useProjects").mockReturnValue(projects);
  const list = Atom.make<readonly EnvironmentThreadShell[]>([first, second]);
  const { topLevelThreadShellsAtom } = environmentThreadShells;
  const registry = AtomRegistry.make();
  const container = document.createElement("div");
  const root = createRoot(container);
  let renders = 0;
  function List() {
    renders++;
    return useSidebarProjectGroups()
      .map((group) => group.title)
      .join(",");
  }
  try {
    Object.assign(environmentThreadShells, { topLevelThreadShellsAtom: list });
    act(() =>
      root.render(
        <RegistryContext value={registry}>
          <List />
        </RegistryContext>,
      ),
    );
    expect(container.textContent).toBe("second,first");
    const before = renders;
    act(() => registry.set(list, [{ ...first, itemCount: 30 }, second]));
    expect(renders).toBe(before);
    act(() => registry.set(list, [chat("first", 3), second]));
    expect(container.textContent).toBe("first,second");
  } finally {
    act(() => root.unmount());
    registry.dispose();
    Object.assign(environmentThreadShells, { topLevelThreadShellsAtom });
    vi.unstubAllGlobals();
  }
});
