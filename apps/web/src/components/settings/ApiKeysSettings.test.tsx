// @vitest-environment jsdom
import {
  EnvironmentId,
  ThreadId,
  type ApiKeyConnection,
  type ApiKeyMetadata,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  rows: [] as ApiKeyMetadata[],
  mac: [] as ApiKeyMetadata[],
  refusal: null as string | null,
  remoteFailed: false,
  allowed: true,
  allowedByEnv: {} as Record<string, boolean>,
  command: vi.fn(),
  hideNames: false,
}));
vi.mock("../../hooks/useSettings", async (original) => ({
  ...(await original<typeof import("../../hooks/useSettings")>()),
  useClientSettings: (select: (settings: typeof DEFAULT_CLIENT_SETTINGS) => unknown) =>
    select({ ...DEFAULT_CLIENT_SETTINGS, screenRecordingPrivacy: state.hideNames }),
  useClientSettingsHydrated: () => true,
}));

const confirm = vi.hoisted(() => vi.fn());

vi.mock("@effect/atom-react", async () => {
  const { createContext } = await import("react");
  return {
    RegistryContext: createContext(null),
    // Permission atoms are plain booleans here; the list query is the only other read.
    useAtomValue: (atom: unknown) =>
      typeof atom === "boolean"
        ? atom
        : [
            {
              environmentId: "remote",
              label: "Remote",
              data: state.remoteFailed ? null : state.rows,
              failed: state.remoteFailed,
              refresh: () => undefined,
            },
            {
              environmentId: "mac",
              label: "Mac",
              data: state.mac,
              failed: false,
              refresh: () => undefined,
            },
          ],
  };
});
vi.mock("../../state/server", () => {
  const command = {
    permissionAtom: (envId: string | null) =>
      envId !== null && envId in state.allowedByEnv ? state.allowedByEnv[envId]! : state.allowed,
  };
  return {
    serverEnvironment: {
      apiKeys: () => null,
      saveApiKey: command,
      updateApiKeyExpiry: command,
      connectApiKey: command,
      deleteApiKey: command,
    },
  };
});
vi.mock("../../confirmDialog", () => ({ requestConfirmDialog: confirm }));
vi.mock("../../state/session", () => ({ useOwnerActionsRefusal: () => state.refusal }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.command }));
vi.mock("./SettingsScopeContext", () => ({
  useSettingsScope: () => ({ connectedEnvironments: [] }),
}));
vi.mock("./settingsLayout", () => ({
  SettingsSection: (props: { headerAction?: ReactNode; children: ReactNode }) => (
    <section>
      {props.headerAction}
      {props.children}
    </section>
  ),
  SettingsRow: (props: {
    title: ReactNode;
    description?: ReactNode;
    control?: ReactNode;
    children?: ReactNode;
  }) => (
    <div>
      {props.title}
      {props.description}
      {props.control}
      {props.children}
    </div>
  ),
}));

import { apiKeyRecipient } from "@t3tools/client-runtime/secret-request";
import { ApiKeysSettings } from "./ApiKeysSettings";

const route = (patch: Partial<ApiKeyConnection> = {}): ApiKeyConnection => ({
  device: "Remote",
  kind: "api",
  tool: "api",
  variable: "API_KEY",
  target: "https://proxy.example.test/v1",
  delivery: "env",
  ...patch,
});
const key = (patch: Partial<ApiKeyMetadata>): ApiKeyMetadata => ({
  id: "example",
  scope: "all",
  threadId: null,
  label: "Example",
  name: "OPENAI_API_KEY",
  createdAt: 1,
  expiresAt: null,
  ...patch,
});

let root: Root, host: HTMLDivElement;
const render = () =>
  act(() => root.render(<ApiKeysSettings selectedEnvironmentId={EnvironmentId.make("remote")} />));
const named = (name: string) =>
  [...host.querySelectorAll("button")].find(
    (b) => (b.getAttribute("aria-label") ?? b.textContent) === name,
  );
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.rows = [];
  state.mac = [];
  state.allowed = true;
  state.remoteFailed = false;
  state.hideNames = false;
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe("apiKeyRecipient", () => {
  it("names the program, how it gets the key and the machine it runs on", () => {
    const program = route({
      device: "Mac",
      kind: "command",
      tool: "example",
      variable: "EXAMPLE_CONFIG",
      target: "/opt/example/bin/example",
      delivery: "file",
      fileTemplate: '{"token":"{{KEY}}"}',
    });
    expect(apiKeyRecipient(program, "EXAMPLE_KEY")).toBe(
      "/opt/example/bin/example runs as you on Mac and gets EXAMPLE_KEY in a private temporary config file.",
    );
    expect(apiKeyRecipient({ ...program, delivery: "stdin" }, "EXAMPLE_KEY")).toContain(
      "on standard input",
    );
  });

  it("shows the default origin only for a custom address with a known default", () => {
    expect(apiKeyRecipient(route({ providerProxy: true }), "OPENAI_API_KEY")).toBe(
      "Requests from Remote send OPENAI_API_KEY to https://proxy.example.test instead of the default https://api.openai.com.",
    );
    expect(apiKeyRecipient(route({ providerProxy: true }), "EXAMPLE_KEY")).toContain(
      "to https://proxy.example.test, a custom address.",
    );
    expect(apiKeyRecipient(route(), "EXAMPLE_KEY")).toBe(
      "Requests from Remote send EXAMPLE_KEY to https://proxy.example.test.",
    );
    expect(
      apiKeyRecipient(route({ kind: "harness", tool: "example-harness" }), "EXAMPLE_KEY"),
    ).toBe(
      "example-harness on Remote gets a private handle. SSHCode sends EXAMPLE_KEY to https://proxy.example.test.",
    );
  });
});

describe("ApiKeysSettings", () => {
  it("offers Retry for keys it could not read, and says why where the computer refuses", () => {
    Object.assign(state, { remoteFailed: true, refusal: null });
    try {
      render();
      expect(host.textContent).toContain("Could not read these keys. Try again.");
      expect(named("Try again")).toBeDefined();
      state.refusal = "This needs a direct connection.";
      render();
      expect(host.textContent).toContain("This needs a direct connection.");
      expect(named("Try again")).toBeUndefined();
    } finally {
      Object.assign(state, { remoteFailed: false, refusal: null });
    }
  });

  it("names no computer on the rows of a computer that has no second one", () => {
    const program = route({
      device: "Mac",
      kind: "service",
      tool: "probe",
      variable: "OPENAI_API_KEY",
      target: "/opt/example/bin/probe",
      argsDigest: "0".repeat(64),
    });
    const asked = route({ device: "Mac", providerProxy: true });
    state.rows = [
      key({ alone: true, connections: [program], proposals: [{ connection: asked, args: [] }] }),
    ];
    render();
    expect(host.textContent).toContain("A chat wants to send this key to proxy.example.test");
    expect(host.textContent).toContain("probe · OPENAI_API_KEY · environment");
    act(() => named("Manage")!.click());
    expect(host.textContent).toContain(
      "/opt/example/bin/probe runs as you and gets OPENAI_API_KEY in its environment.",
    );
    expect(named("Disconnect probe")).toBeDefined();
    act(() => named("Review")!.click());
    expect(host.textContent).toContain(
      "Requests with OPENAI_API_KEY go to https://proxy.example.test instead of the default https://api.openai.com.",
    );
    // "Remote" stays as the label of the test's computer; no row adds a computer's name.
    expect(host.textContent).not.toMatch(/\bMac\b|on Remote|from Remote|· Remote ·/);
  });

  it("shows the owner exactly where a proposed proxy sends the key before connecting", async () => {
    const proxy = route({ providerProxy: true });
    state.rows = [key({ proposals: [{ connection: proxy, args: [] }] })];
    render();
    act(() => named("Manage")!.click());
    expect(host.textContent).toContain("until you revoke the key with its provider");
    act(() => named("Review")!.click());
    expect(host.textContent).toContain(
      "Requests from Remote send OPENAI_API_KEY to https://proxy.example.test instead of the default https://api.openai.com.",
    );
    state.command.mockResolvedValue({ _tag: "Success" });
    await act(async () => named("Allow")!.click());
    expect(state.command.mock.calls[0]?.[0].input).toEqual({
      action: "connect",
      id: "example",
      connection: proxy,
    });
  });

  it("puts what waits first, on the key's own row, and asks the computer it waits on", async () => {
    const program = (tool: string) =>
      route({
        kind: "command",
        tool,
        variable: "PARALLEL_API_KEY",
        target: "/work/.venv/bin/python",
      });
    const proposal = (script: string) => ({
      connection: program(script),
      args: [`/work/${script}`, "--rate", "5"],
    });
    const shared = key({ id: "parallel", label: "Parallel", name: "PARALLEL_API_KEY" });
    state.rows = [
      key({ id: "alpha", label: "Alpha", name: "ALPHA_TOKEN" }),
      { ...shared, proposals: [proposal("run_probe.py"), proposal("report.py")] },
    ];
    state.mac = [{ ...shared, proposals: [proposal("on_mac.py")] }];
    render();
    const text = () => host.textContent!;
    // Read without opening anything, and above every key that waits for nothing.
    for (const line of [
      "run_probe.py on Remote wants this key",
      "report.py on Remote wants this key",
      "on_mac.py on Remote wants this key",
    ])
      expect(text().indexOf(line)).toBeGreaterThan(-1);
    expect(text().indexOf("run_probe.py on")).toBeLessThan(text().indexOf("Default keys"));
    expect(text().indexOf("run_probe.py on")).toBeLessThan(text().indexOf("ALPHA_TOKEN"));
    expect(text()).toContain("Other keys 1");
    expect(text()).not.toContain("--rate");

    act(() => named("Review")!.click());
    expect(text()).toContain("/work/.venv/bin/python /work/run_probe.py --rate 5");
    expect(text()).toContain("/work/.venv/bin/python /work/report.py --rate 5");
    expect(text()).not.toContain("/work/on_mac.py");
    state.command.mockResolvedValue({ _tag: "Success" });
    const press = (label: string, at: number) =>
      act(async () => {
        const buttons = [...host.querySelectorAll("button")];
        buttons.filter((button) => button.textContent === label)[at]!.click();
      });
    await press("Not now", 1);
    expect(state.command.mock.calls[0]?.[0]).toMatchObject({
      environmentId: "remote",
      input: { action: "dismiss", id: "parallel", connection: { tool: "report.py" } },
    });
    act(() => named("Review")!.click());
    await press("Allow", 2);
    expect(state.command.mock.calls[1]?.[0]).toMatchObject({
      environmentId: "mac",
      input: { action: "connect", id: "parallel", connection: { tool: "on_mac.py" } },
    });
  });

  it("edits a Mac-managed choice from the Remote tab using only the matching Mac owner session", async () => {
    const record = key({ name: "TEST_OPENAI_KEY", macManaged: true, storedOn: "Mac" });
    state.rows = [{ ...record, storedOn: "Remote", originalMacCopy: true }];
    state.mac = [record];
    render();
    expect(named("Choose OpenAI")).toBeUndefined();
    act(() => named("More providers")!.click());
    act(() => named("Choose OpenAI")!.click());
    const select = document.querySelector<HTMLSelectElement>("select")!;
    act(() => {
      select.value = record.id;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(document.body.textContent).toContain("save there and sync to Remote");
    state.command.mockResolvedValue({ _tag: "Success" });
    await act(async () => {
      [...document.querySelectorAll("button")]
        .find((x) => x.textContent === "Save default")!
        .click();
    });
    expect(state.command).toHaveBeenCalledTimes(1);
    expect(state.command.mock.calls[0]?.[0]).toMatchObject({
      environmentId: "mac",
      input: { id: record.id, action: "assign" },
    });
    expect(state.command.mock.calls[0]?.[0].input).not.toHaveProperty("secret");
  });
  it("opens Gemini unassigned and saves a pasted key with its chosen one-year expiry in one call", async () => {
    state.rows = [key({ name: "GEMINI_API_KEY_AUTO" })];
    render();
    expect(host.textContent).not.toMatch(/who made you|US-lab|special-token/i);
    expect(named("Choose Google Gemini")).toBeUndefined();
    act(() => named("More providers")!.click());
    act(() => named("Choose Google Gemini")!.click());
    expect(document.body.textContent).not.toMatch(/who made you|US-lab|special-token/i);
    expect(document.querySelector('input[maxlength="200"]')).toBeNull();
    const press = (label: string) =>
      [...document.querySelectorAll("button")].find((b) => b.textContent === label)!.click();
    expect(document.querySelector("select")?.value).toBe("");
    act(() => press("Paste new key"));
    const field = document.querySelector<HTMLInputElement>("input[type=password]")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        field,
        "fake-value",
      );
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const year = 365 * 86_400_000;
    const start = Date.now();
    act(() => press("1 year"));
    state.command.mockResolvedValue({ _tag: "Success" });
    await act(async () => press("Save default"));
    expect(state.command).toHaveBeenCalledTimes(1);
    const input = state.command.mock.calls[0]?.[0].input;
    expect(input.action).toBe("add-project");
    expect(input.projectKey).toEqual({ provider: "GEMINI_API_KEY" });
    expect(input.expiresAt).toBeGreaterThanOrEqual(start + year);
    expect(input.expiresAt).toBeLessThanOrEqual(Date.now() + year);
  });
  it("puts defaults first, exposes expiry and actual spend, and only sends public metadata for a choice", async () => {
    state.rows = [
      key({
        name: "PROJECT_A",
        expiresAt: Date.now() + 86400000,
        projectKey: { provider: "OPENAI_API_KEY" },
        projectUsage: [
          {
            projectId: "p1",
            name: "Demo run",
            requests: 2,
            charged: 1,
            failed: 0,
            costUsd: 0.35,
            lastAt: 9,
          },
        ],
      }),
      key({ id: "b", name: "PROJECT_B" }),
    ];
    render();
    expect(host.textContent).toContain("Your agents run on your subscriptions");
    expect(host.textContent).toContain("Expires");
    expect(host.querySelector("details")?.open).toBe(false);
    expect(named("Change OpenAI")).toBeDefined();
    act(() => named("Manage OpenAI")!.click());
    expect(host.textContent).toContain("Demo run · 2 requests · $0.35");
    act(() => named("Change OpenAI")!.click());
    const select = document.querySelector<HTMLSelectElement>("select")!;
    act(() => {
      select.value = "b";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    state.command.mockResolvedValue({ _tag: "Success" });
    const confirm = [...document.querySelectorAll("button")].find(
      (x) => x.textContent === "Save default",
    )!;
    expect(
      [...document.querySelectorAll("button[aria-pressed=true]")].map((b) => b.textContent),
    ).toContain("Never");
    await act(async () => confirm.click());
    expect(state.command.mock.calls.at(-1)?.[0].input).toEqual({
      action: "assign",
      id: "b",
      previous: null,
      replaceId: "example",
      projectKey: { provider: "OPENAI_API_KEY" },
    });
  });
  it("deletes a key only after the question is answered with yes", async () => {
    state.rows = [key({})];
    state.command.mockResolvedValue({ _tag: "Success" });
    render();
    confirm.mockResolvedValueOnce(false);
    await act(async () => named("Delete Example key")!.click());
    expect(confirm.mock.lastCall?.[0]).toContain("Delete Example?");
    expect(state.command).not.toHaveBeenCalled();

    confirm.mockResolvedValueOnce(true);
    await act(async () => named("Delete Example key")!.click());
    expect(state.command.mock.lastCall?.[0].input).toEqual({ action: "delete", id: "example" });
  });
  it("hides key management without an owner grant", () => {
    state.allowed = false;
    state.rows = [key({ connections: [route({ providerProxy: true })] })];
    render();
    expect(host.textContent).toContain("OPENAI_API_KEY");
    expect(named("Add API key")).toBeUndefined();
    expect(named("Manage")).toBeUndefined();
    expect(named("Delete Example key")).toBeUndefined();
  });
});

it("keeps chosen keys visible and submits Modal's two masked fields in one expiring edit", async () => {
  state.rows = [
    key({
      name: "EXAMPLE_OPENAI",
      projectKey: { provider: "OPENAI_API_KEY" },
      expiresAt: Date.now() + 365 * 86400000,
    }),
  ];
  render();
  const press = (label: string) =>
    [...document.body.querySelectorAll("button")].find((b) => b.textContent === label)!;
  expect(named("Change OpenAI")).toBeDefined();
  expect(named("Add provider")).toBeDefined();
  expect(named("Choose Modal")).toBeUndefined();
  act(() => named("More providers")!.click());
  expect(named("Choose Vast.ai")).toBeDefined();
  expect(named("Choose Weights & Biases")).toBeDefined();
  act(() => named("More providers")!.click());
  expect(named("Change OpenAI")).toBeDefined();
  expect(named("Choose Modal")).toBeUndefined();
  act(() => named("More providers")!.click());
  act(() => named("Choose Modal")!.click());
  act(() => press("Paste new key").click());
  expect(document.body.textContent).toContain("MODAL_TOKEN_ID");
  expect(document.body.textContent).toContain("MODAL_TOKEN_SECRET");
  const fields = document.body.querySelectorAll<HTMLInputElement>("input[type=password]");
  expect(fields).toHaveLength(2);
  const type = (field: HTMLInputElement, v: string) =>
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, v);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  type(fields[0]!, "fixture-id");
  expect(press("Save default").disabled).toBe(true);
  type(fields[1]!, "fixture-secret");
  expect(document.body.textContent).not.toMatch(/fixture-id|fixture-secret/);
  act(() => press("1 year").click());
  state.command.mockResolvedValue({ _tag: "Success" });
  await act(async () => press("Save default").click());
  expect(state.command).toHaveBeenCalledTimes(1);
  const input = state.command.mock.calls[0]?.[0].input;
  expect(input).toMatchObject({
    action: "modal-default",
    previous: null,
    selection: { kind: "paste", expiresAt: expect.any(Number) },
  });
  expect(JSON.stringify(input)).not.toMatch(/fixture-id|fixture-secret/);
});

it("clears a Mac-managed Modal default on the Mac instead of the other computer", async () => {
  const pair = { provider: "MODAL_TOKEN_ID" as const, pairId: "pair-1" };
  const secretPair = { provider: "MODAL_TOKEN_SECRET" as const, pairId: "pair-1" };
  const idRow = key({
    id: "modal-id",
    name: "MODAL_TOKEN_ID",
    macManaged: true,
    storedOn: "Mac",
    projectKey: pair,
  });
  const secretRow = key({
    id: "modal-secret",
    name: "MODAL_TOKEN_SECRET",
    macManaged: true,
    storedOn: "Mac",
    projectKey: secretPair,
  });
  state.rows = [
    { ...idRow, storedOn: "Remote", originalMacCopy: true },
    { ...secretRow, storedOn: "Remote", originalMacCopy: true },
  ];
  state.mac = [idRow, secretRow];
  render();
  act(() => named("Change Modal")!.click());
  state.command.mockResolvedValue({ _tag: "Success" });
  await act(async () => {
    [...document.body.querySelectorAll("button")]
      .find((b) => b.textContent === "Clear default")!
      .click();
  });
  expect(state.command).toHaveBeenCalledWith({
    environmentId: "mac",
    input: { action: "modal-default", previous: "pair-1", selection: { kind: "clear" } },
  });
});

it("opens Replace for a Mac-owned key even when the other computer is read-only", async () => {
  state.allowedByEnv = { tower: false, mac: true };
  try {
    const macKey = key({ id: "mac-key", name: "MAC_KEY", storedOn: "Mac", scope: "all" });
    state.rows = [];
    state.mac = [macKey];
    render();
    act(() => {
      [...host.querySelectorAll("button")].find((b) => b.textContent === "Manage")!.click();
    });
    act(() => {
      [...host.querySelectorAll("button")].find((b) => b.textContent === "Replace key")!.click();
    });
    expect(document.body.textContent).toContain("Replace API key");
  } finally {
    state.allowedByEnv = {};
  }
});

it("keeps the chat, repo and folders of a key approval to itself while names are hidden", () => {
  const permission = {
    id: "00000000-0000-4000-8000-000000000001",
    chat: { device: "Remote" as const, id: ThreadId.make("chat"), title: "Secret launch" },
    at: 1,
    provider: "OPENAI_API_KEY",
    endpoint: null,
  };
  state.rows = [
    key({
      projectPermissions: [
        permission,
        {
          ...permission,
          id: "00000000-0000-4000-8000-000000000002",
          repo: { root: "/code/launchpad", otherRoot: "/work/launchpad", name: "launchpad" },
        },
      ],
    }),
  ];
  render();
  const words = () => host.innerHTML;
  for (const word of ["Secret launch", "launchpad", "/code/launchpad", "/work/launchpad"])
    expect(words()).toContain(word);
  state.hideNames = true;
  render();
  expect(words()).not.toMatch(/Secret launch|launchpad/);
  expect(host.querySelectorAll('[aria-label^="Revoke "]')).toHaveLength(2);
});

it("does not name the computers of the keys while names are hidden", () => {
  state.mac = [key({})];
  state.remoteFailed = true;
  render();
  expect(host.textContent).toContain("Keys on Remote are unavailable");
  state.hideNames = true;
  render();
  expect(host.textContent).toMatch(/Keys on Computer \w+ are unavailable/);
});

it("uses the same private key name in the saved list, its delete button and replacement dialog", async () => {
  state.rows = [
    key({
      name: "FROST_SERVICE",
      label: "Frost",
      projectUsage: [
        {
          projectId: "p1",
          name: "Frost project",
          requests: 2,
          charged: 1,
          failed: 0,
          costUsd: 0.35,
          lastAt: 9,
        },
      ],
    }),
  ];
  render();
  expect(host.textContent).toContain("Frost FROST_SERVICE");
  state.hideNames = true;
  render();
  expect(host.innerHTML).not.toMatch(/frost/i);
  const name = host.textContent?.match(/Key [a-z0-9]{7}/)?.[0];
  expect(name).toBeDefined();
  expect(named(`Delete ${name} key`)).toBeDefined();
  act(() => named("Manage")!.click());
  await act(async () => named("Replace key")!.click());
  expect(document.body.textContent).toContain(`Replace ${name}`);
  expect(document.body.textContent).not.toMatch(/frost/i);
});

it("keeps a proposal and running tool private while Allow uses the original connection", async () => {
  const command = route({
    kind: "command",
    tool: "zuqtool",
    target: "/apps/zuqprogram",
    resolved: "/src/zuqresolved",
    variable: "ZUQ_VAR",
    baseVariable: "ZUQ_BASE",
    fileTemplate: "zuqtemplate {{KEY}}",
  });
  const proxy = route({ providerProxy: true, target: "https://zuqproxy.invalid/v1" });
  state.rows = [
    key({
      connections: [command, proxy],
      proposals: [
        {
          connection: command,
          args: ["/opt/zuqarg"],
          publicOptions: [{ name: "zuqoption", value: "zuqvalue" }],
        },
      ],
    }),
  ];
  render();
  act(() => named("Manage")!.click());
  act(() => named("Review")!.click());
  for (const word of [
    "zuqprogram",
    "zuqtool",
    "zuqresolved",
    "ZUQ_VAR",
    "ZUQ_BASE",
    "zuqtemplate",
    "zuqarg",
    "zuqoption",
    "zuqvalue",
    "zuqproxy",
  ])
    expect(host.textContent).toContain(word);
  state.hideNames = true;
  render();
  expect(host.innerHTML).not.toMatch(/zuq/i);
  expect(host.textContent).toContain("OPENAI_API_KEY");
  expect(host.textContent).toContain("https://api.openai.com");
  expect(host.querySelector('[aria-label^="Disconnect "]')?.ariaLabel).toMatch(/ on Computer \w+/);
  // Nobody can allow what they cannot read.
  expect(named("Allow")!.disabled).toBe(true);
  expect(host.textContent).toContain("Turn off screen recording privacy");
  state.hideNames = false;
  render();
  state.command.mockResolvedValue({ _tag: "Success" });
  await act(async () => named("Allow")!.click());
  expect(state.command.mock.lastCall?.[0].input).toEqual({
    action: "connect",
    id: "example",
    connection: command,
  });
});

it("masks custom default and proxy details and submits the real prefilled name in Paste mode", async () => {
  const projectKey = {
    provider: "ZUQ_CUSTOM_API_KEY",
    custom: { title: "Zuqservice", origin: "https://zuqservice.invalid" },
  };
  state.rows = [
    key({
      name: "ZUQ_SAVED",
      projectKey,
      connections: [route({ providerProxy: true, target: "https://zuqproxy.invalid/v1" })],
    }),
  ];
  render();
  act(() => named("Change Zuqservice")!.click());
  const dialog = () => document.querySelector('[role="dialog"]')!;
  const press = (label: string) =>
    [...dialog().querySelectorAll("button")].find((b) => b.textContent === label)!.click();
  expect(dialog().textContent).toContain("Zuqservice default");
  expect(dialog().textContent).toContain("https://zuqproxy.invalid/v1");
  state.hideNames = true;
  render();
  expect(dialog().textContent).not.toMatch(/zuq/i);
  act(() => press("Paste new key"));
  const name = dialog().querySelector<HTMLInputElement>("label input")!;
  expect(name.value).toMatch(/^Key \w+$/);
  expect(name.readOnly).toBe(true);
  state.hideNames = false;
  render();
  expect(name.value).toBe("ZUQ_CUSTOM_API_KEY");
  expect(name.readOnly).toBe(false);
  state.hideNames = true;
  render();
  const field = dialog().querySelector<HTMLInputElement>("input[type=password]")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      field,
      "fixture-only",
    );
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  state.command.mockResolvedValue({ _tag: "Success" });
  await act(async () => press("Save default"));
  expect(state.command.mock.lastCall?.[0].input).toMatchObject({
    action: "add-project",
    name: "ZUQ_CUSTOM_API_KEY",
    projectKey,
  });
});
