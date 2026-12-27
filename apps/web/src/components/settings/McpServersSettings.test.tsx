// @vitest-environment jsdom
import { DEFAULT_SERVER_SETTINGS, EnvironmentId, type ServerSettings } from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const h = vi.hoisted(() => ({
  settings: null as unknown,
  skills: [] as Array<{ name: string; settingsEnabled: boolean }>,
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
    updateSettings: { permissionAtom: () => "permission" },
    toolsList: () => null,
  },
}));
vi.mock("../../confirmDialog", () => ({ requestConfirmDialog: h.confirm }));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({ data: h.skills.length ? { skills: h.skills } : null }),
}));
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

import { McpServersSettings, SkillDefaultsSettings } from "./McpServersSettings";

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

const write = (label: string, value: string) =>
  act(async () => {
    const field = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(
      `[aria-label="${label}"]`,
    )!;
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });

beforeEach(() => {
  h.skills = [];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  h.update.mockReset().mockResolvedValue({ _tag: "Success" });
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it("switching one skill leaves another window's skill choice alone", async () => {
  h.settings = settings({ disabledSkills: [] });
  h.skills = [{ name: "Indigo", settingsEnabled: true }];
  await act(async () =>
    root.render(<SkillDefaultsSettings environmentId={EnvironmentId.make("computer")} />),
  );
  await act(async () =>
    document.querySelector<HTMLElement>('[aria-label="Start agents with Indigo"]')!.click(),
  );
  const latest = settings({ disabledSkills: ["Violet"] });
  const saved = applyServerSettingsPatch(latest, h.update.mock.lastCall?.[0].input.patch);
  expect(saved.disabledSkills).toEqual(["Violet", "Indigo"]);
});

it("holds the submitted server fields until the reply, then lets a failed save be corrected", async () => {
  h.settings = settings({});
  let fail!: () => void;
  h.update.mockReturnValueOnce(
    new Promise((resolve) => {
      fail = () => resolve({ _tag: "Failure" });
    }),
  );
  await render();
  await press("Add server");
  await write("Server name", "orchid");
  await write("Server configuration", '{"command":"example"}');
  await press("Save");
  const name = document.querySelector<HTMLInputElement>('[aria-label="Server name"]')!;
  const config = document.querySelector<HTMLTextAreaElement>(
    '[aria-label="Server configuration"]',
  )!;
  for (const field of [name, config]) {
    field.focus();
    expect(document.activeElement).not.toBe(field);
  }
  await act(async () => fail());
  name.focus();
  expect(document.activeElement).toBe(name);
  expect(name.value).toBe("orchid");
  config.focus();
  expect(document.activeElement).toBe(config);
  expect(config.value).toBe('{"command":"example"}');
  await write("Server name", "lily");
  await press("Save");
  expect(document.querySelector('[aria-label="Server name"]')).toBeNull();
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
    mcpServers: { notes: { ...server(false), only: "none" } },
  });
});

it("keeps the project's own choices when switching one of its servers", async () => {
  const current = settings({
    projectSettingsOverrides: {
      sample: {
        defaultAutoPull: true,
        branchNamePrefix: "sample/",
        mcpServers: { notes: server(true) },
      },
    },
  });
  h.settings = current;
  h.scope = {
    kind: "project",
    members: [{ id: "sample", title: "Sample", environmentId: "computer" }],
  };
  try {
    await render();
    await act(async () => {
      document
        .querySelector<HTMLElement>('[aria-label="Give agents notes in this project"]')!
        .click();
    });
    const saved = applyServerSettingsPatch(current, h.update.mock.lastCall?.[0].input.patch);
    expect(saved.projectSettingsOverrides).toEqual({
      sample: {
        defaultAutoPull: true,
        branchNamePrefix: "sample/",
        mcpServers: { notes: server(false) },
      },
    });
    const latest = settings({
      projectSettingsOverrides: {
        sample: { mcpServers: { notes: changed, calendar: server(true) } },
      },
    });
    const late = applyServerSettingsPatch(latest, h.update.mock.lastCall?.[0].input.patch);
    expect(late.projectSettingsOverrides).toEqual({
      sample: { mcpServers: { notes: { ...changed, enabled: false }, calendar: server(true) } },
    });
  } finally {
    h.scope = { kind: "all" };
  }
});

it("takes a project's own on or off along when a server is renamed", async () => {
  h.settings = settings({
    mcpServers: { notes: server(true) },
    projectSettingsOverrides: {
      quiet: { defaultThreadEnvMode: "local", mcpServers: { notes: { enabled: false } } },
      own: { mcpServers: { notes: server(true) } },
      other: {},
    },
  });
  await render();
  await press("Edit");
  await write("Server name", "diary");
  await press("Save");

  expect(h.update.mock.lastCall?.[0].input.patch).toEqual({
    mcpServers: { notes: null, diary: { ...server(true), from: "notes", only: "none" } },
    projectSettingsOverrideKeys: ["mcpServers"],
    projectMcpServerEdit: { from: "notes", name: "diary", only: "none" },
    projectSettingsOverrides: {
      quiet: { defaultThreadEnvMode: "local", mcpServers: { diary: { enabled: false } } },
    },
  });
});

const changed = {
  ...server(true),
  transport: { ...server(true).transport, command: "new-command" },
};

it("a delayed switch cannot revert the command or revive a removed server", async () => {
  h.settings = settings({ mcpServers: { notes: server(true) } });
  await render();
  await act(async () =>
    document.querySelector<HTMLElement>('[aria-label="Give agents notes"]')!.click(),
  );
  const patch = h.update.mock.lastCall?.[0].input.patch;
  const current = settings({ mcpServers: { notes: changed } });
  expect(applyServerSettingsPatch(current, patch).mcpServers.notes).toEqual({
    ...changed,
    enabled: false,
  });
  expect(applyServerSettingsPatch(settings({}), patch).mcpServers).toEqual({});
});

it("an edited command keeps a switch turned off before the write arrived", async () => {
  h.settings = settings({ mcpServers: { notes: server(true) } });
  await render();
  await press("Edit");
  await write("Server configuration", '{"command":"new-command"}');
  await press("Save");
  const current = settings({ mcpServers: { notes: server(false) } });
  const patch = h.update.mock.lastCall?.[0].input.patch;
  expect(applyServerSettingsPatch(current, patch).mcpServers.notes).toEqual({
    ...changed,
    enabled: false,
  });
});

it("keeps a new command saved elsewhere when only renaming a server", async () => {
  h.settings = settings({ mcpServers: { notes: server(true) } });
  await render();
  await press("Edit");
  await write("Server name", "diary");
  h.settings = settings({ mcpServers: { notes: changed } });
  await render();
  expect(document.querySelector("textarea")!.value).toContain("new-command");
  await press("Save");
  const current = settings({ mcpServers: { notes: { ...changed, enabled: false } } });
  const result = applyServerSettingsPatch(current, h.update.mock.lastCall?.[0].input.patch);
  expect(result.mcpServers).toEqual({ diary: { ...changed, enabled: false } });
  expect(h.update.mock.lastCall?.[0].input.patch.mcpServers).toEqual({
    notes: null,
    diary: { ...changed, from: "notes", only: "none" },
  });
});

it("keeps the local text and warns before overwriting a changed server configuration", async () => {
  h.settings = settings({ mcpServers: { notes: server(true) } });
  await render();
  await press("Edit");
  await write("Server configuration", '{"command":"local"}');
  h.settings = settings({ mcpServers: { notes: changed } });
  await render();
  await press("Save");
  expect(h.update).not.toHaveBeenCalled();
  expect(document.querySelector("textarea")!.value).toContain("local");
  expect(document.querySelector("[role=alert]")?.textContent).toContain("changed elsewhere");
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

it("keeps a project server added while another server's removal was being confirmed", async () => {
  const project = (servers: object) =>
    settings({ projectSettingsOverrides: { sample: { mcpServers: servers } } });
  h.scope = {
    kind: "project",
    members: [{ id: "sample", title: "Sample", environmentId: "computer" }],
  };
  try {
    h.settings = project({ notes: server(true) });
    await render();
    await press("Edit");
    let answer!: (confirmed: boolean) => void;
    h.confirm.mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        answer = resolve;
      }),
    );
    await press("Remove server");
    const current = project({ notes: server(true), calendar: server(false) });
    h.settings = current;
    await render();
    await act(async () => answer(true));
    const saved = applyServerSettingsPatch(current, h.update.mock.lastCall?.[0].input.patch);
    expect(saved.projectSettingsOverrides).toEqual({
      sample: { mcpServers: { calendar: server(false) } },
    });
    const later = project({ notes: server(true), weather: server(true) });
    const after = applyServerSettingsPatch(later, h.update.mock.lastCall?.[0].input.patch);
    expect(after.projectSettingsOverrides).toEqual({
      sample: { mcpServers: { weather: server(true) } },
    });
  } finally {
    h.scope = { kind: "all" };
  }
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
