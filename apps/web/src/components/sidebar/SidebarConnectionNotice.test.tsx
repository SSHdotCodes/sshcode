// @vitest-environment jsdom
import { RegistryContext } from "@effect/atom-react";
import { Atom, AtomRegistry } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const navigate = vi.hoisted(() => vi.fn());
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));
vi.mock("../ui/sidebar", () => ({ useSidebar: () => ({ isMobile: false }) }));
vi.mock("../../hooks/usePrivacyMode", () => import("../../test/namesShown"));
const phases = Atom.make<ReadonlyMap<string, string>>(new Map());
vi.mock("../../state/presentation", () => ({
  environmentSummaries: {
    get shownPhasesAtom() {
      return phases;
    },
    shownConnectionAtom: (id: string) =>
      Atom.map(phases, (map) => ({ phase: map.get(id), error: "No reply" })),
  },
  useConnectionIssue: () => ({ kind: "unreachable", since: Date.parse("2026-12-24T21:10:00Z") }),
}));
vi.mock("../../connection/catalog", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentCatalog: {
      catalogValueAtom: Atom.make({ entries: new Map([["off", { enabled: false }]]) }),
    },
  };
});
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    updateStateAtom: (id: string) => Atom.make({ status: id === "updating" ? "running" : "idle" }),
  },
}));
vi.mock("../../state/primaryEnvironment", async () => {
  const { Atom } = await import("effect/reactivity");
  return { primaryEnvironmentIdAtom: Atom.make(null) };
});
vi.mock("../../state/environmentLabels", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    displayLabelsAtom: Atom.make(
      new Map([
        ["a", "Desk"],
        ["b", "Loft"],
      ]),
    ),
  };
});
import { SidebarConnectionNotice } from "./SidebarConnectionNotice";

it("keeps one way to Connections for lasting outages and takes it away on recovery", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const registry = AtomRegistry.make();
  const element = document.createElement("div");
  const root = createRoot(element);
  const update = (a: string, b: string) =>
    act(async () =>
      registry.set(
        phases,
        new Map([
          ["a", a],
          ["b", b],
          ["updating", "reconnecting"],
          // Switched off, and its SSHCode is too old as well.
          ["off", "unsupported"],
        ]),
      ),
    );
  try {
    await act(async () =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <SidebarConnectionNotice />
        </RegistryContext.Provider>,
      ),
    );
    await update("available", "connecting");
    expect(element.textContent).toBe("");
    await update("reconnecting", "connected");
    expect(element.textContent).toContain("Can't reach Desk");
    // On the viewer's own clock, whatever zone the tests run in.
    expect(element.textContent).toContain(
      new Date("2026-12-24T21:10:00Z").toLocaleTimeString("en-US", {
        hour: "numeric",
        minute: "2-digit",
      }),
    );
    await update("reconnecting", "error");
    expect(element.querySelectorAll("button")).toHaveLength(1);
    expect(element.textContent).toContain("Desk, Loft");
    await act(async () => element.querySelector("button")!.click());
    expect(navigate).toHaveBeenCalledWith({ to: "/settings/connections" });
    await update("connected", "connected");
    expect(element.textContent).toBe("");
  } finally {
    await act(async () => root.unmount());
    registry.dispose();
    vi.unstubAllGlobals();
  }
});
