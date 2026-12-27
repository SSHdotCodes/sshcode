// @vitest-environment jsdom

import { RegistryContext } from "@effect/atom-react";
import type { ServerConfig } from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const discovery = vi.hoisted(() => ({ shouldFail: true }));
const studioConfig = Atom.make<ServerConfig | null>(null);

vi.mock("../connection/catalog", async () => {
  const { Atom } = await import("effect/reactivity");
  const Stream = await import("effect/Stream");
  const Option = await import("effect/Option");
  const { BearerConnectionProfile, BearerConnectionTarget } =
    await import("@t3tools/client-runtime/connection");
  const { desktopLocalConnectionId } = await import("../connection/desktopLocal");
  const { EnvironmentId } = await import("@t3tools/contracts");
  const entries = new Map(
    ["desk", "studio"].map((id) => {
      const environmentId = EnvironmentId.make(id);
      const target = new BearerConnectionTarget({
        connectionId: id === "desk" ? desktopLocalConnectionId("wsl:desk") : "bearer:studio",
        environmentId,
        label: "Quartz",
      });
      return [
        environmentId,
        {
          target,
          profile: Option.some(
            new BearerConnectionProfile({
              connectionId: target.connectionId,
              environmentId,
              label: target.label,
              httpBaseUrl: `https://${id}.example.test`,
              wsBaseUrl: `wss://${id}.example.test`,
            }),
          ),
          enabled: true,
        },
      ] as const;
    }),
  );
  return {
    environmentCatalog: {
      catalogValueAtom: Atom.make({ isReady: true, entries }),
      catalogAtom: Atom.make(
        Stream.suspend(() =>
          discovery.shouldFail
            ? Stream.fail(new Error("Registry stream failed."))
            : Stream.succeed({ isReady: true, entries: new Map() }),
        ),
      ),
      networkStatusValueAtom: Atom.make("online"),
    },
  };
});
vi.mock("./presentation", async () => {
  const { Atom } = await import("effect/reactivity");
  const { environmentCatalog } = await import("../connection/catalog");
  const { createEnvironmentSummaryAtoms, createEnvironmentPresentationAtoms } =
    await import("@t3tools/client-runtime/state/presentation");
  const { AsyncResult } = await import("effect/reactivity");
  const { AVAILABLE_CONNECTION_STATE } = await import("@t3tools/client-runtime/connection");
  const { catalogValueAtom } = environmentCatalog;
  const environmentPresentations = createEnvironmentPresentationAtoms({
    catalogValueAtom,
    stateAtom: () => Atom.make(AsyncResult.success(AVAILABLE_CONNECTION_STATE)),
    serverConfigValueAtom: (id) =>
      id === "studio"
        ? studioConfig
        : Atom.make({ environment: { label: "Subsystem", capabilities: {} } } as ServerConfig),
  });
  return {
    environmentPresentations,
    environmentSummaries: createEnvironmentSummaryAtoms({
      catalogValueAtom,
      presentationAtom: environmentPresentations.presentationAtom,
    }),
    useEnvironmentPresentation: vi.fn(),
  };
});
vi.mock("./primaryEnvironment", () => ({ primaryEnvironmentIdAtom: {} }));
vi.mock("./relay", () => ({ relayEnvironmentDiscovery: {} }));
vi.mock("./session", () => ({ usePreparedConnection: vi.fn() }));

import { useEnvironments, useEnvironmentIdentities } from "./environments";

it("distinguishes namesakes and follows a paired computer's rename without replacing desktop labels", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const registry = AtomRegistry.make();
  const root = createRoot(document.createElement("div"));
  const labels = new Map<string, string[]>();
  function Computers() {
    const { environments } = useEnvironments();
    const identities = useEnvironmentIdentities();
    labels.set(
      "picker",
      environments.map((env) => env.label),
    );
    labels.set(
      "sidebar",
      identities.map((env) => env.label),
    );
    labels.set(
      "saved",
      environments.map((env) => env.entry.target.label),
    );
    return null;
  }
  try {
    await act(async () =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <Computers />
        </RegistryContext.Provider>,
      ),
    );
    expect(labels.get("picker")).toEqual([
      "Quartz · desk.example.test",
      "Quartz · studio.example.test",
    ]);
    expect(labels.get("sidebar")).toEqual(labels.get("picker"));
    expect(labels.get("saved")).toEqual(["Quartz", "Quartz"]);

    // The paired computer came back with a new name. Neither name needs a suffix now.
    await act(async () =>
      registry.set(studioConfig, {
        environment: { label: "Garden", capabilities: {} },
      } as ServerConfig),
    );
    expect(labels.get("picker")).toEqual(["Quartz", "Garden"]);
    expect(labels.get("sidebar")).toEqual(labels.get("picker"));
    expect(labels.get("saved")).toEqual(["Quartz", "Quartz"]);
  } finally {
    await act(async () => root.unmount());
    registry.dispose();
    vi.unstubAllGlobals();
  }
});

function Probe() {
  const { isReady, error, refresh } = useEnvironments();
  return (
    <div>
      {isReady ? "Settled" : "Loading"}
      {error}
      <button onClick={refresh}>Retry</button>
    </div>
  );
}

it("settles a failed registry stream and starts it again on retry", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  discovery.shouldFail = true;
  const registry = AtomRegistry.make();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <Probe />
        </RegistryContext.Provider>,
      ),
    );
    expect(host.textContent).toContain("SettledRegistry stream failed.");
    expect(host.textContent).not.toContain("Loading");
    discovery.shouldFail = false;
    await act(async () => host.querySelector("button")?.click());
    expect(host.textContent).toBe("SettledRetry");
  } finally {
    await act(async () => root.unmount());
    registry.dispose();
    host.remove();
    vi.unstubAllGlobals();
  }
});
