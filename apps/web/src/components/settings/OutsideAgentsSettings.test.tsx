// @vitest-environment jsdom
import { RegistryContext } from "@effect/atom-react";
import { DEFAULT_SERVER_SETTINGS, EnvironmentId, type ServerSettings } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const h = vi.hoisted(() => ({ settings: null as unknown, save: vi.fn() }));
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
  useOutsideAgents: () => ({ on: false, acceptingUntil: null, pending: [], answer: vi.fn() }),
}));
vi.mock("./settingsLayout", () => ({
  SettingsSection: ({ children }: { children: ReactNode }) => <section>{children}</section>,
  SettingsRow: ({ control }: { control: ReactNode }) => <div>{control}</div>,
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
