// @vitest-environment jsdom
import { RegistryContext, RegistryProvider } from "@effect/atom-react";
import { ThreadId } from "@t3tools/contracts";
import { Atom, type AtomRegistry } from "effect/reactivity";
import { act, Profiler, use } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { makeThreadFixture } from "../../test-fixtures";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { SidebarDayStrip } from "./SidebarDayStrip";

const atoms = await vi.hoisted(async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    chats: Atom.keepAlive(Atom.make<ReadonlyArray<unknown>>([])),
    subagents: Atom.keepAlive(Atom.make<ReadonlyArray<unknown>>([])),
    presentations: Atom.make(new Map()),
  };
});
vi.mock("../../state/threads", () => ({
  environmentThreadShells: { threadShellsAtom: atoms.chats },
  subagentDayRunsAtom: atoms.subagents,
}));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: { presentationsAtom: atoms.presentations },
}));

const NOW = Date.parse("2026-12-24T15:30:00.000Z");
vi.mock("../../hooks/useNowMinute", () => ({ useNowMinuteMs: () => NOW }));

it("draws only when the day changed, not on every change of a chat", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const chat = (id: string, patch: Partial<EnvironmentThreadShell> = {}) =>
    ({
      ...makeThreadFixture({ id: ThreadId.make(id) }),
      createdAt: new Date(NOW).toISOString(),
      // The strip leaves out a chat nobody wrote in.
      latestUserMessageAt: new Date(NOW).toISOString(),
      ...patch,
    }) as EnvironmentThreadShell;
  let registry!: AtomRegistry.AtomRegistry;
  const TakeRegistry = () => {
    registry = use(RegistryContext);
    return null;
  };
  let renders = 0;
  const host = document.createElement("div");
  const root = createRoot(host);
  const show = (chats: ReadonlyArray<EnvironmentThreadShell>) =>
    act(async () => registry.set(atoms.chats as Atom.Writable<ReadonlyArray<unknown>>, chats));
  await act(async () =>
    root.render(
      <RegistryProvider>
        <TakeRegistry />
        <Profiler id="strip" onRender={() => renders++}>
          <SidebarDayStrip />
        </Profiler>
      </RegistryProvider>,
    ),
  );
  await show([chat("one"), chat("two")]);
  const label = () => host.querySelector("section")!.getAttribute("aria-label");
  expect(label()).toContain("2 chats");

  renders = 0;
  for (let update = 0; update < 60; update++) {
    await show([chat("one", { updatedAt: new Date(NOW + update).toISOString() }), chat("two")]);
  }
  expect(renders).toBe(0);

  await show([chat("one"), chat("two"), chat("three")]);
  expect(renders).toBe(1);
  expect(label()).toContain("3 chats");
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});
