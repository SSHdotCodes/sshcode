// @vitest-environment jsdom
import { EnvironmentId, type ApiKeyConnection, type ApiKeyMetadata } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Redacted from "effect/Redacted";
import { ApiKeysSettings } from "./ApiKeysSettings";
const state = vi.hoisted(() => ({
  rows: [] as ApiKeyMetadata[],
  mac: [] as ApiKeyMetadata[],
  error: false,
  allowed: true,
  refresh: vi.fn(),
  save: vi.fn(),
  alert: vi.fn(),
}));
vi.mock("@effect/atom-react", () => ({ useAtomValue: (v: boolean) => v }));
vi.mock("../../state/server", () => {
  const command = { permissionAtom: () => state.allowed };
  return {
    serverEnvironment: {
      apiKeys: ({ environmentId }: { environmentId: string }) => environmentId,
      saveApiKey: command,
      updateApiKeyExpiry: command,
    },
  };
});
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (id: string) => ({
    data: id === "mac" ? state.mac : state.rows,
    error: state.error,
    refresh: state.refresh,
  }),
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.save }));
vi.mock("react-native", () => ({
  Alert: { alert: (...args: unknown[]) => state.alert(...args) },
  Platform: { OS: "ios" },
  Pressable: ({
    onPress,
    children,
    disabled,
  }: {
    onPress: () => void;
    children: ReactNode;
    disabled?: boolean;
  }) => (
    <button onClick={onPress} disabled={disabled}>
      {children}
    </button>
  ),
  View: "div",
  ScrollView: "div",
}));
vi.mock("../../components/AppSheet", () => ({
  AppSheet: ({ children, onClose }: { children: ReactNode; onClose: () => void }) => (
    <aside>
      <button onClick={onClose}>Cancel</button>
      {children}
    </aside>
  ),
}));
vi.mock("../../components/AppText", () => ({
  AppText: "span",
  AppTextInput: ({
    onChangeText,
    value,
    secureTextEntry,
  }: {
    onChangeText: (value: string) => void;
    value: string;
    secureTextEntry?: boolean;
  }) => (
    <input
      type={secureTextEntry ? "password" : "text"}
      value={value}
      onChange={(e) => onChangeText(e.currentTarget.value)}
    />
  ),
}));
type Action = { onPress: () => void; label: string; disabled?: boolean };
function ActionButton({ onPress, label, disabled }: Action) {
  return (
    <button disabled={disabled} onClick={onPress}>
      {label}
    </button>
  );
}
vi.mock("../../components/MaterialButton", () => ({ MaterialButton: ActionButton }));
vi.mock("../../components/ListRow", () => ({ ListRow: ActionButton }));
vi.mock("../../components/ListRowLayout", () => ({ ListRowLayout: "div" }));
vi.mock("./components/SettingsActionRow", () => ({ SettingsActionRow: ActionButton }));
vi.mock("../threads/use-visible-second-clock", () => ({ useVisibleMinuteClock: () => Date.now() }));
vi.mock("@expo/ui/community/datetime-picker", () => ({ DateTimePicker: () => null }));
vi.mock("../threads/RequestActionButton", () => ({ RequestActionButton: ActionButton }));
let root: Root, host: HTMLDivElement;
const render = () =>
  act(() => root.render(<ApiKeysSettings environmentId={EnvironmentId.make("demo")} />));
const button = (name: string) =>
  [...host.querySelectorAll("button")].find((b) => b.textContent === name)!;
const fill = (type: string, value: string) =>
  act(() => {
    const input = host.querySelector<HTMLInputElement>("input[type=" + type + "]")!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
beforeEach(() => {
  state.rows = [];
  state.mac = [];
  state.allowed = true;
  state.error = false;
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  vi.resetAllMocks();
});
it.each(["Google Gemini", "OpenRouter", "MiniMax"])(
  "starts %s without any note for agents",
  (name) => {
    render();
    act(() => button("More providers").click());
    act(() => button(name).click());
    expect(host.textContent).not.toMatch(/who made you|US-lab|special-token/i);
    expect(host.textContent).not.toMatch(/Note for agents|Rule shown to agents|Training flagged/);
  },
);
it("keeps a failed entry private and clears the field after both failure and dismissal", async () => {
  render();
  act(() => button("Add API key").click());
  fill("text", "TEST_KEY");
  fill("password", "throwaway-input");
  state.save.mockResolvedValue({ _tag: "Failure" });
  await act(async () => button("Save key").click());
  expect(host.textContent).toContain("Couldn’t add");
  expect(host.innerHTML).not.toContain("throwaway-input");
  expect(state.save.mock.calls[0]?.[0].input.replaceId).toBeNull();
  expect(() => Redacted.value(state.save.mock.calls[0]?.[0].input.secret)).toThrow();
  fill("password", "another");
  act(() => button("Cancel").click());
  act(() => button("Add API key").click());
  expect(host.querySelector<HTMLInputElement>("input[type=password]")?.value).toBe("");
  expect(state.refresh).not.toHaveBeenCalled();
});
it("replaces only the selected all-chat entry and refreshes Settings", async () => {
  state.rows = [
    {
      id: "current",
      scope: "all",
      threadId: null,
      label: "Example",
      name: "TEST_KEY",
      createdAt: 1,
      expiresAt: null,
    },
  ];
  render();
  act(() => button("Other keys").click());
  act(() => button("Example · TEST_KEY").click());
  act(() => button("Replace key").click());
  expect(host.querySelector("aside input[type=text]")).toBeNull();
  fill("password", "throwaway-replacement");
  state.save.mockResolvedValue({ _tag: "Success" });
  await act(async () =>
    host.querySelector<HTMLButtonElement>("aside button:not(:first-child)")!.click(),
  );
  expect(state.save.mock.calls[0]?.[0].input).toMatchObject({
    action: "save",
    replaceId: "current",
    name: "TEST_KEY",
  });
  expect(state.refresh).toHaveBeenCalledOnce();
  expect(host.querySelector("aside")).toBeNull();
});
it("hides private entry when the owner grant is missing", () => {
  state.error = true;
  render();
  expect(host.textContent).toContain("Could not load");
  expect(button("Add API key")).toBeUndefined();
});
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
it("names the program or address that gets the key, and its machine, before connecting", async () => {
  const proxy = route({ providerProxy: true });
  const program = route({
    device: "Mac",
    kind: "command",
    tool: "example",
    variable: "EXAMPLE_CONFIG",
    target: "/opt/example/bin/example",
    delivery: "file",
    fileTemplate: '{"token":"{{KEY}}"}',
  });
  state.rows = [
    key({
      proposals: [
        { connection: proxy, args: [] },
        { connection: program, args: [] },
      ],
    }),
  ];
  render();
  if (!button("Example · OPENAI_API_KEY")) act(() => button("Other keys").click());
  act(() => button("Example · OPENAI_API_KEY").click());
  expect(host.textContent).toContain(
    "Requests from Remote send OPENAI_API_KEY to https://proxy.example.test instead of the default https://api.openai.com.",
  );
  expect(host.textContent).toContain(
    "/opt/example/bin/example runs as you on Mac and gets OPENAI_API_KEY in a private temporary config file.",
  );
  state.save.mockResolvedValue({ _tag: "Success" });
  await act(async () => button("Connect").click());
  expect(state.save.mock.calls[0]?.[0].input).toEqual({
    action: "connect",
    id: "example",
    connection: proxy,
  });
});
it("confirms deletion without promising to recall a copy a tool already has", async () => {
  state.rows = [key({ connections: [route({ providerProxy: true })] })];
  render();
  if (!button("Example · OPENAI_API_KEY")) act(() => button("Other keys").click());
  act(() => button("Example · OPENAI_API_KEY").click());
  expect(host.textContent).toContain("Disconnect or Delete stops SSHCode from sharing this key.");
  act(() => button("Delete key").click());
  expect(state.save).not.toHaveBeenCalled();
  const [title, message, actions] = state.alert.mock.calls[0]!;
  expect(title).toBe("Delete OPENAI_API_KEY?");
  expect(message).toContain("can keep using it until you revoke the key with its provider");
  state.save.mockResolvedValue({ _tag: "Success" });
  await act(async () => actions[1].onPress());
  expect(state.save.mock.calls[0]?.[0].input).toEqual({ action: "delete", id: "example" });
});
it("edits an older Mac key from Remote through the Mac and drops the edit when the Mac disconnects", async () => {
  const keyOnMac = key({ name: "JUDGE_KEY", storedOn: "Mac", macManaged: true });
  state.rows = [{ ...keyOnMac, storedOn: "Remote", originalMacCopy: true }];
  state.mac = [keyOnMac];
  const connected = () =>
    act(() =>
      root.render(
        <ApiKeysSettings
          environmentId={EnvironmentId.make("demo")}
          macId={EnvironmentId.make("mac")}
        />,
      ),
    );
  connected();
  if (!button("OpenAI")) act(() => button("More providers").click());
  act(() => button("OpenAI").click());
  act(() => button("JUDGE_KEY").click());
  expect(host.textContent).toContain("save there and sync to Remote");
  render();
  expect(button("Save default")).toBeUndefined();
  expect(state.save).not.toHaveBeenCalled();
  connected();
  if (!button("OpenAI")) act(() => button("More providers").click());
  act(() => button("OpenAI").click());
  act(() => button("JUDGE_KEY").click());
  state.save.mockResolvedValue({ _tag: "Success" });
  await act(async () => button("Save default").click());
  expect(state.save.mock.calls[0]?.[0]).toMatchObject({
    environmentId: "mac",
    input: { action: "assign", id: keyOnMac.id },
  });
  expect(state.save.mock.calls[0]?.[0].input).not.toHaveProperty("secret");
});
it("routes managing a Mac-managed default key from a remote host to the Mac", async () => {
  const keyOnMac = key({
    name: "JUDGE_KEY",
    storedOn: "Mac",
    macManaged: true,
    projectKey: { provider: "OPENAI_API_KEY" },
  });
  state.rows = [{ ...keyOnMac, storedOn: "Remote", originalMacCopy: true }];
  state.mac = [keyOnMac];
  act(() =>
    root.render(
      <ApiKeysSettings
        environmentId={EnvironmentId.make("demo")}
        macId={EnvironmentId.make("mac")}
      />,
    ),
  );
  act(() => button("OpenAI").click());
  act(() => button("Manage saved key").click());
  act(() => button("Example · JUDGE_KEY").click());
  act(() => button("30 days").click());
  state.save.mockResolvedValue({ _tag: "Success" });
  await act(async () => button("Save expiry").click());
  expect(state.save.mock.calls[0]?.[0]).toMatchObject({
    environmentId: "mac",
    input: { action: "update", id: keyOnMac.id },
  });
});
it("uses a saved key in a project, folds other keys and offers a named second account", async () => {
  state.rows = [key({ name: "JUDGE_KEY" })];
  render();
  expect(host.textContent).toContain("Default keys");
  expect(host.textContent).not.toContain("JUDGE_KEY");
  expect(button("OpenAI")).toBeUndefined();
  act(() => button("More providers").click());
  act(() => button("OpenAI").click());
  act(() => button("JUDGE_KEY").click());
  const start = Date.now();
  act(() => button("7 days").click());
  state.save.mockResolvedValue({ _tag: "Success" });
  await act(async () => button("Save default").click());
  expect(state.save.mock.calls[0]?.[0].input).toEqual({
    action: "assign",
    expiry: { previous: null, expiresAt: expect.any(Number) },
    id: "example",
    previous: null,
    replaceId: null,
    projectKey: { provider: "OPENAI_API_KEY" },
  });
  const selected = state.save.mock.calls[0]?.[0].input.expiry.expiresAt;
  expect(selected).toBeGreaterThanOrEqual(start + 7 * 86400000);
  expect(selected).toBeLessThanOrEqual(Date.now() + 7 * 86400000);
  state.rows = [key({ name: "JUDGE_KEY", projectKey: { provider: "OPENAI_API_KEY" } })];
  render();
  act(() => button("OpenAI").click());
  act(() => button("Add account").click());
  expect(host.querySelector<HTMLInputElement>("input")?.value).toBe("Account 2");
  act(() => button("Paste new key").click());
  expect(button("Custom date")).toBeDefined();
  act(() => button("1 year").click());
  fill("password", "fake-not-real-value");
  await act(async () => button("Save account").click());
  const input = state.save.mock.calls.at(-1)?.[0].input;
  expect(input.action).toBe("add-project");
  expect(input.expiresAt).toBeGreaterThanOrEqual(start + 365 * 86400000);
  expect(input.expiresAt).toBeLessThanOrEqual(Date.now() + 365 * 86400000);
  expect(input.projectKey.account).toBe("Account 2");
  expect(() => Redacted.value(input.secret)).toThrow();
  expect(host.textContent).not.toContain("fake-not-real-value");
});
it("hides open key management when the owner grant goes away", () => {
  state.rows = [key({ connections: [route({ providerProxy: true })] })];
  render();
  if (!button("Example · OPENAI_API_KEY")) act(() => button("Other keys").click());
  act(() => button("Example · OPENAI_API_KEY").click());
  expect(button("Delete key")).toBeDefined();
  state.allowed = false;
  render();
  expect(button("Add API key")).toBeUndefined();
  expect(button("Delete key")).toBeUndefined();
  expect(button("Disconnect api")).toBeUndefined();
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
    [...host.querySelectorAll("button")].find((b) => b.textContent === label)!;
  expect(button("OpenAI")).toBeDefined();
  expect(button("Add provider")).toBeDefined();
  expect(button("Modal")).toBeUndefined();
  act(() => button("More providers")!.click());
  expect(button("Vast.ai")).toBeDefined();
  expect(button("Weights & Biases")).toBeDefined();
  act(() => button("More providers")!.click());
  expect(button("OpenAI")).toBeDefined();
  expect(button("Modal")).toBeUndefined();
  act(() => button("More providers")!.click());
  act(() => button("Modal")!.click());
  act(() => press("Paste new key").click());
  expect(host.textContent).toContain("MODAL_TOKEN_ID");
  expect(host.textContent).toContain("MODAL_TOKEN_SECRET");
  const fields = host.querySelectorAll<HTMLInputElement>("input[type=password]");
  expect(fields).toHaveLength(2);
  const type = (field: HTMLInputElement, v: string) =>
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, v);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  type(fields[0]!, "fixture-id");
  expect(press("Save default").disabled).toBe(true);
  type(fields[1]!, "fixture-secret");
  expect(host.textContent).not.toMatch(/fixture-id|fixture-secret/);
  act(() => press("1 year").click());
  state.save.mockResolvedValue({ _tag: "Success" });
  await act(async () => press("Save default").click());
  expect(state.save).toHaveBeenCalledTimes(1);
  const input = state.save.mock.calls[0]?.[0].input;
  expect(input).toMatchObject({
    action: "modal-default",
    previous: null,
    selection: { kind: "paste", expiresAt: expect.any(Number) },
  });
  expect(JSON.stringify(input)).not.toMatch(/fixture-id|fixture-secret/);
});
