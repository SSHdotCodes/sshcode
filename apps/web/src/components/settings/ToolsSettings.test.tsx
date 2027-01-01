// @vitest-environment jsdom
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderInstanceId,
  type AgentToolPolicy,
} from "@t3tools/contracts";
import { act } from "react";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const h = vi.hoisted(() => ({
  policy: { enabled: true, tools: {}, providers: {} } as AgentToolPolicy,
  saved: [] as AgentToolPolicy[],
  query: null as unknown,
  failNext: false,
  interrupted: false,
}));
const tools = [
  ["preview_open", "browser", "Open a tab", "Opens a page in the browser beside the chat."],
  ["preview_act", "browser", "Click and type", "Clicks, types and scrolls on a page."],
  ["search_x", "X", "Search X", "Finds posts on X."],
].map(([name, group, title, description]) => ({
  name,
  group,
  title,
  description,
  readonly: name === "search_x",
}));

vi.mock("~/hooks/usePrivacyMode", () => import("~/test/namesShown"));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => true }));
vi.mock("../../state/server", () => ({
  serverEnvironment: { updateSettings: { permissionAtom: () => "permission" } },
  agentToolsEnvironment: { state: () => "tools", refresh: "refresh" },
}));
vi.mock("../../state/query", () => ({ useEnvironmentQuery: () => h.query }));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand:
    (command: unknown) =>
    async (request: { input: { patch?: { agentToolPolicy: AgentToolPolicy } } }) => {
      const next = request.input.patch?.agentToolPolicy;
      if (command === "refresh" || !next) return { _tag: "Interrupted" };
      if (h.interrupted) return AsyncResult.failure(Cause.interrupt());
      if (h.failNext) {
        h.failNext = false;
        throw new Error("No space left");
      }
      h.saved.push(next);
      return { _tag: "Success", value: { agentToolPolicy: next } };
    },
}));
vi.mock("./McpServersSettings", () => ({ McpServersSettings: () => null }));
vi.mock("./SharedSkillsSettings", () => ({ SharedSkillsSettings: () => null }));
vi.mock("./settingsLayout", async (load) => {
  const layout = await load<typeof import("./settingsLayout")>();
  return {
    ...layout,
    SettingsPageContainer: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    SettingsRow: (row: Record<"title" | "description" | "status" | "control", React.ReactNode>) => (
      <div data-slot="settings-row">
        <h3>{row.title}</h3>
        <p>{row.description}</p>
        <small>{row.status}</small>
        {row.control}
      </div>
    ),
  };
});
vi.mock("./SettingsScopeContext", () => {
  const environment = {
    environmentId: "mac",
    label: "Mac",
    serverConfig: {
      settings: DEFAULT_SERVER_SETTINGS,
      providers: [{ instanceId: "codex", driver: "codex", displayName: "Codex" }],
      agentToolsSettings: true,
    },
  };
  const scope = {
    environment,
    connectedEnvironments: [environment],
    scope: { kind: "environment", environmentIds: ["mac"], label: "Mac" },
  };
  return { useSettingsScope: () => scope, useOptionalSettingsScope: () => scope };
});

import { ToolsSettingsPanel } from "./ToolsSettings";

let root: Root;
const codex = ProviderInstanceId.make("codex");
const show = async (policy: Partial<AgentToolPolicy> = {}) => {
  h.policy = { enabled: true, tools: {}, providers: {}, ...policy };
  h.query = { data: { tools, policy: h.policy }, error: null, isPending: false, isSuccess: false };
  await act(async () => root.render(<ToolsSettingsPanel />));
};
const rows = () =>
  [...document.querySelectorAll("[data-slot=settings-row] h3")].map((title) => title.textContent);
const labelled = (label: string) => document.querySelector<HTMLElement>(`[aria-label="${label}"]`);
const press = (element: HTMLElement | null | undefined) => act(async () => element!.click());
const group = (name: string) =>
  [...document.querySelectorAll<HTMLElement>("h3 button")].find((b) => b.textContent === name);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  h.saved = [];
  h.failNext = false;
  h.interrupted = false;
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it("lists groups, and a group's tools once it is opened", async () => {
  await show();
  expect(rows()).toEqual(["All SSHCode tools", "Browser", "X"]);
  await press(group("Browser"));
  expect(rows()).toEqual(["All SSHCode tools", "Browser", "Open a tab", "Click and type", "X"]);
});

it.each([true, false])(
  "reports an unanswered change to a group that started enabled=%s",
  async (enabled) => {
    vi.useFakeTimers();
    try {
      const stored = { tools: { search_x: enabled } };
      h.interrupted = true;
      await show(stored);
      const toggle = () => labelled("All providers: all X tools");
      await press(toggle());
      expect(toggle()?.getAttribute("aria-checked")).toBe(String(enabled));
      expect(document.querySelector("[role=alert]")?.textContent).toContain("Save not confirmed");
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(h.saved).toHaveLength(0);
      await act(() => root.render(null));
      await show(stored);
      expect(toggle()?.getAttribute("aria-checked")).toBe(String(enabled));
      h.interrupted = false;
      await press(toggle());
      expect(h.saved.at(-1)?.tools.search_x).toBe(!enabled);
      expect(document.querySelector("[role=alert]")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  },
);

it("stands half-way when some tools of a group are on, and one press turns on the rest", async () => {
  await show({ tools: { preview_open: false } });
  const browser = labelled("All providers: all browser tools");
  expect(browser?.getAttribute("aria-checked")).toBe("mixed");
  expect(document.body.textContent).toContain("1 of 2 on");
  await press(browser);
  expect(h.saved).toEqual([
    { enabled: true, tools: { preview_open: true, preview_act: true }, providers: {} },
  ]);
  await press(labelled("All providers: all browser tools"));
  expect(h.saved.at(-1)?.tools).toEqual({ preview_open: false, preview_act: false });
});

it("opens what a search finds and leaves out the rest", async () => {
  await show();
  const search = labelled("Search SSHCode tools") as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "type");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(rows()).toEqual(["Browser", "Click and type"]);
  await press(group("Browser"));
  expect(rows()).toEqual(["Browser"]);
});

it("says when a provider has its own choice", async () => {
  await show({ providers: { [codex]: { tools: { search_x: false } } } });
  await press(group("X"));
  expect(document.body.textContent).toContain("Read only · 1 provider has its own choice");
});

it("brings the single choices back after Disable all, until something else is chosen", async () => {
  const before = { tools: { preview_open: false } };
  await show(before);
  const undo = () =>
    [...document.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Undo"));
  expect(undo()).toBeUndefined();
  await press(labelled("Disable all SSHCode tools globally"));
  expect(h.saved.at(-1)).toMatchObject({ enabled: false, tools: {} });
  await press(undo());
  expect(h.saved.at(-1)).toEqual({ enabled: true, providers: {}, ...before });
  expect(undo()).toBeUndefined();

  await press(labelled("Disable all SSHCode tools globally"));
  expect(undo()).toBeDefined();
  await press(labelled("All providers: all X tools"));
  expect(undo()).toBeUndefined();
});

it("keeps Undo after a second press changes nothing or a write fails", async () => {
  const before = { tools: { preview_act: false } };
  await show(before);
  const undo = () =>
    [...document.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Undo"));
  await press(labelled("Disable all SSHCode tools globally"));
  await press(labelled("Disable all SSHCode tools globally"));
  expect(undo()).toBeDefined();
  expect(h.saved).toHaveLength(1);

  h.failNext = true;
  await press(labelled("Enable all SSHCode tools globally"));
  expect(undo()).toBeDefined();
  h.failNext = true;
  await press(undo());
  expect(document.body.textContent).toContain("No space left");
  expect(undo()).toBeDefined();
  await press(undo());
  expect(h.saved.at(-1)).toEqual({ enabled: true, providers: {}, ...before });
  expect(undo()).toBeUndefined();
});
