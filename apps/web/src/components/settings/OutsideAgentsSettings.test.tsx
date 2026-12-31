// @vitest-environment jsdom
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { __setClientSettingsForTests, persistClientSettingsPatch } from "../../hooks/useSettings";
import { RegistryContext } from "@effect/atom-react";
import {
  AuthSessionId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type ServerSettings,
} from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const h = vi.hoisted(() => ({ settings: null as unknown, save: vi.fn(), on: false }));
vi.mock("~/state/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/state/server")>();
  const { Atom } = await import("effect/reactivity");
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      settingsValueAtom: () => h.settings,
      outsideAgentsCommand: { permissionAtom: () => Atom.make(true) },
    },
  };
});
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => h.save }));
vi.mock("../OutsideAgentPrompt", () => ({
  useOutsideAgents: () => ({ on: h.on, acceptingUntil: null, pending: [], answer: vi.fn() }),
}));
vi.mock("./settingsLayout", () => ({
  SettingsSection: ({ children }: { children: ReactNode }) => <section>{children}</section>,
  SettingsRow: ({ title, control }: { title: ReactNode; control: ReactNode }) => (
    <div>
      {title}
      {control}
    </div>
  ),
  useRelativeTimeTick: () => 0,
}));

import { OutsideAgentsSettings } from "./OutsideAgentsSettings";

it("stays on from the click until the server's settings arrive", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const registry = AtomRegistry.make();
  const settings = Atom.make<ServerSettings | null>({
    ...DEFAULT_SERVER_SETTINGS,
    outsideAgents: false,
  }).pipe(Atom.keepAlive);
  h.settings = settings;
  h.save.mockResolvedValue(AsyncResult.success(undefined));
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <RegistryContext.Provider value={registry}>
        <OutsideAgentsSettings
          environmentId={EnvironmentId.make("mac")}
          agents={[]}
          revokingSessionId={null}
          onDisconnect={() => undefined}
        />
      </RegistryContext.Provider>,
    ),
  );
  const shown = () => host.querySelector("[role=switch]")!.getAttribute("aria-checked");
  expect(shown()).toBe("false");
  // The server answers before its changed settings reach this window.
  await act(async () => host.querySelector<HTMLElement>("[role=switch]")!.click());
  expect(h.save).toHaveBeenCalledOnce();
  expect(shown()).toBe("true");
  await act(async () =>
    registry.set(settings, { ...DEFAULT_SERVER_SETTINGS, outsideAgents: true }),
  );
  expect(shown()).toBe("true");
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("masks approved app names while preserving public clients and the disconnect target", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  const registry = AtomRegistry.make();
  h.on = true;
  h.settings = Atom.make({ ...DEFAULT_SERVER_SETTINGS, outsideAgents: true });
  const disconnect = vi.fn();
  const apps = ["Marble desk", "ChatGPT"].map((name, index) => ({
    name,
    sessionId: AuthSessionId.make(`app-${index}`),
    connected: true,
    scopes: [],
    issuedAt: "2026-12-02T10:00:00.000Z",
    lastConnectedAt: null,
  }));
  try {
    await act(async () =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <OutsideAgentsSettings
            environmentId={EnvironmentId.make("desktop")}
            agents={apps}
            revokingSessionId={null}
            onDisconnect={disconnect}
          />
        </RegistryContext.Provider>,
      ),
    );
    expect(host.textContent).toContain("Marble desk");
    await act(async () =>
      persistClientSettingsPatch({ screenRecordingPrivacy: true }, async () => {}),
    );
    expect(host.textContent).not.toContain("Marble desk");
    expect(host.textContent).toContain("ChatGPT");
    await act(async () =>
      [...host.querySelectorAll("button")]
        .find((button) => button.textContent === "Disconnect")!
        .click(),
    );
    expect(disconnect).toHaveBeenCalledWith(apps[0]!.sessionId);
  } finally {
    h.on = false;
    await act(async () => root.unmount());
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    host.remove();
    vi.unstubAllGlobals();
  }
});
