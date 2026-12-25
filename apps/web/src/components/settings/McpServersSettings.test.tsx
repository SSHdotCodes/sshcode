// @vitest-environment jsdom
import { DEFAULT_SERVER_SETTINGS, EnvironmentId, type ServerSettings } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const h = vi.hoisted(() => ({
  settings: null as unknown,
  update: vi.fn(),
  confirm: vi.fn(),
  scope: { kind: "all" } as object,
  hideNames: false,
}));
vi.mock("../../hooks/useSettings", async (original) => ({
  ...(await original<typeof import("../../hooks/useSettings")>()),
  useClientSettings: (select: (settings: typeof DEFAULT_CLIENT_SETTINGS) => unknown) =>
    select({ ...DEFAULT_CLIENT_SETTINGS, screenRecordingPrivacy: h.hideNames }),
  useClientSettingsHydrated: () => true,
}));

vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) => (atom === "settings" ? h.settings : true),
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    settingsValueAtom: () => "settings",
    agentMcpServers: { permissionAtom: () => "permission" },
    updateSettings: {},
    toolsList: () => null,
  },
}));
vi.mock("../../confirmDialog", () => ({ requestConfirmDialog: h.confirm }));
vi.mock("../../state/query", () => ({ useEnvironmentQuery: () => ({ data: null }) }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => h.update }));
vi.mock("./SettingsScopeContext", () => ({
  useSettingsScope: () => ({ scope: h.scope }),
}));
vi.mock("./settingsLayout", () => ({
  SettingsSection: (props: { title: string; headerAction?: ReactNode; children: ReactNode }) => (
    <section aria-label={props.title}>
      {props.headerAction}
      {props.children}
    </section>
  ),
  SettingsRow: (props: { control?: ReactNode }) => <div>{props.control}</div>,
}));

import { McpServersSettings } from "./McpServersSettings";

const server = (enabled: boolean) => ({
  enabled,
  transport: { type: "stdio" as const, command: "notes-mcp", args: [], env: [] },
});
const settings = (patch: object) => ({ ...DEFAULT_SERVER_SETTINGS, ...patch }) as ServerSettings;

let root: Root;
const render = () =>
  act(async () =>
    root.render(<McpServersSettings environmentId={EnvironmentId.make("computer")} />),
  );
const press = (name: string) =>
  act(async () =>
    [...document.querySelectorAll("button")].find((b) => b.textContent === name)!.click(),
  );

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  h.update.mockReset().mockResolvedValue({ _tag: "Success" });
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it("keeps a server off that was switched off beside its open editor", async () => {
  h.settings = settings({ mcpServers: { notes: server(true) } });
  await render();
  await press("Edit");
  // The switch in the row stays usable while the editor is open.
  h.settings = settings({ mcpServers: { notes: server(false) } });
  await render();
  await press("Save");

  expect(h.update.mock.lastCall?.[0].input.patch).toEqual({
    mcpServers: { notes: server(false) },
  });
});

it("takes a project's own on or off along when a server is renamed", async () => {
  h.settings = settings({
    mcpServers: { notes: server(true) },
    projectSettingsOverrides: {
      quiet: { mcpServers: { notes: { enabled: false } } },
      own: { mcpServers: { notes: server(true) } },
      other: {},
    },
  });
  await render();
  await press("Edit");
  const name = document.querySelector<HTMLInputElement>("[aria-label='Server name']")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "diary");
    name.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await press("Save");

  expect(h.update.mock.lastCall?.[0].input.patch).toEqual({
    mcpServers: { notes: null, diary: server(true) },
    projectSettingsOverrides: { quiet: { mcpServers: { diary: { enabled: false } } } },
  });
});

it("removes a server only after the question", async () => {
  h.settings = settings({ mcpServers: { notes: server(true) } });
  await render();
  await press("Edit");
  h.confirm.mockResolvedValueOnce(false);
  await press("Remove server");
  expect(h.confirm.mock.lastCall?.[0]).toContain("Remove notes?");
  expect(h.update).not.toHaveBeenCalled();
  h.confirm.mockResolvedValueOnce(true);
  await press("Remove server");
  expect(h.update.mock.lastCall?.[0].input.patch).toEqual({ mcpServers: { notes: null } });
});

it("names neither the project nor its computer while names are hidden", async () => {
  h.settings = settings({});
  h.scope = {
    kind: "project",
    members: [
      {
        id: "rocket",
        title: "Rocket",
        environmentId: "computer",
        environmentLabel: "Living room Mac",
      },
    ],
  };
  const title = () => [...document.querySelectorAll("section")].at(-1)!.getAttribute("aria-label");
  try {
    await render();
    expect(title()).toBe("MCP servers for Rocket on Living room Mac");
    h.hideNames = true;
    await render();
    expect(title()).toMatch(/^MCP servers for Project \w+ on Computer \w+$/);
  } finally {
    h.scope = { kind: "all" };
    h.hideNames = false;
  }
});
