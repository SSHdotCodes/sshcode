// @vitest-environment jsdom
import type { AutoModelMenu } from "@t3tools/client-runtime/auto-model";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { act, type ComponentProps, Fragment, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { deriveProviderInstanceEntries } from "../../providerInstances";
import { ProviderModelPicker } from "./ProviderModelPicker";

vi.mock("@legendapp/list/react", () => ({
  LegendList: ({
    data,
    renderItem,
  }: {
    readonly data: readonly string[];
    readonly renderItem: (row: { item: string; index: number }) => ReactNode;
  }) => data.map((item, index) => <Fragment key={item}>{renderItem({ item, index })}</Fragment>),
}));

const claude = ProviderInstanceId.make("claudeAgent");
const provider: ServerProvider = {
  instanceId: claude,
  driver: ProviderDriverKind.make("claudeAgent"),
  displayName: "Claude Code",
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-17T00:00:00.000Z",
  models: [
    { slug: "claude-opus-5-6", name: "Claude Opus 5.6", isCustom: false, capabilities: null },
    { slug: "claude-sonnet-5-6", name: "Claude Sonnet 5.6", isCustom: false, capabilities: null },
  ],
  slashCommands: [],
  skills: [],
};
const entries = deriveProviderInstanceEntries([provider]);
const modelOptions = new Map([[claude, provider.models]]);
const selectAuto = vi.fn();
const change = vi.fn();
const openChange = vi.fn();

let host: HTMLDivElement;
let root: Root;

function render(props: Partial<ComponentProps<typeof ProviderModelPicker>> = {}) {
  act(() =>
    root.render(
      <ProviderModelPicker
        environmentId={null}
        activeInstanceId={claude}
        model="claude-opus-5-6"
        lockedProvider={null}
        instanceEntries={entries}
        modelOptionsByInstance={modelOptions}
        triggerEffort={{ label: "High", level: 3, barCount: 5, fx: 0, accent: null } as never}
        onInstanceModelChange={change}
        onOpenChange={openChange}
        open
        {...props}
      />,
    ),
  );
}

const rows = () => [...document.querySelectorAll<HTMLElement>("[role='option']")];
const names = () =>
  rows().map((row) => row.querySelector(".text-xs.font-medium")?.textContent ?? "");
const row = (name: string) => rows()[names().indexOf(name)]!;
const trigger = () => document.querySelector<HTMLElement>("[data-chat-provider-model-picker]")!;
const effort = () => document.querySelector("[data-chat-provider-model-picker-effort]");

function openClaudeModels() {
  act(() => document.querySelector<HTMLButtonElement>('button[aria-label="Anthropic"]')!.click());
}

function search(query: string) {
  const input = document.querySelector<HTMLInputElement>('input[placeholder="Search models…"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, query);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.clearAllMocks();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  localStorage.clear();
  vi.unstubAllGlobals();
});

it("keeps Auto out of the lists and finds it only where a chat can start on it", () => {
  render({ onSelectAuto: selectAuto });
  openClaudeModels();
  expect(names()).toEqual(["Claude Opus 5.6", "Claude Sonnet 5.6"]);
  search("auto");
  expect(names()).toEqual(["Auto"]);
  expect(row("Auto").textContent).toContain("Picks a model for each new chat");
  expect(row("Auto").getAttribute("aria-selected")).toBe("false");
  expect(row("Auto").querySelector('[aria-label="Add to favorites"]')).not.toBeNull();

  render();
  expect(names()).toEqual([]);
  // A comparison names its own models.
  render({ onSelectAuto: selectAuto, selectedModels: [] });
  expect(names()).toEqual([]);
});

it("answers a search in a running chat with a new chat on Auto, and stays out of its lists", () => {
  render({ onSelectAuto: selectAuto, autoOpensChat: true });
  search("auto");
  expect(names()).toEqual(["Auto"]);
  expect(row("Auto").textContent).toContain("Opens a new chat and picks its model");
  // Starred here, it waits in the favorites of a new chat, not of this one.
  act(() => row("Auto").querySelector<HTMLElement>('[aria-label="Add to favorites"]')!.click());
  search("");
  act(() => document.querySelector<HTMLButtonElement>('button[aria-label="Favorites"]')!.click());
  expect(names()).not.toContain("Auto");
  search("auto");
  act(() => row("Auto").click());
  expect(selectAuto).toHaveBeenCalledOnce();
  expect(openChange).toHaveBeenLastCalledWith(false);
});

it("still says how to fill an empty favorites list", () => {
  render({ onSelectAuto: selectAuto });
  act(() => document.querySelector<HTMLButtonElement>('button[aria-label="Favorites"]')!.click());
  expect(names()).toEqual([]);
  expect(document.body.textContent).toContain("Star a model to keep it here.");
});

it("points to setup when the first task has no agent that can run a model", () => {
  render({
    model: "",
    instanceEntries: deriveProviderInstanceEntries([
      { ...provider, installed: false, status: "error", auth: { status: "unknown" } },
    ]),
  });
  expect(document.body.textContent).toContain("Settings › Providers");
  expect(document.body.textContent).not.toContain("Star a model");
  // Refreshing after setup should restore the usual favorites hint in the same picker.
  render({ model: "" });
  expect(document.body.textContent).toContain("Star a model to keep it here.");
});

it("picks Auto and closes", () => {
  render({ onSelectAuto: selectAuto });
  search("auto");
  act(() => row("Auto").click());
  expect(selectAuto).toHaveBeenCalledOnce();
  expect(change).not.toHaveBeenCalled();
  expect(openChange).toHaveBeenLastCalledWith(false);
});

it("finds Auto by its name", () => {
  render({ onSelectAuto: selectAuto });
  search("auto");
  expect(names()).toEqual(["Auto"]);
  search("sonnet");
  expect(names()).toEqual(["Claude Sonnet 5.6"]);
});

it("reads Auto without an effort until a model is picked", () => {
  render({
    onSelectAuto: selectAuto,
    autoSelected: true,
    reasoningColumn: <div data-testid="reasoning" />,
  });
  expect(trigger().textContent).toBe("Auto");
  expect(effort()).toBeNull();
  expect(document.querySelector("[data-testid='reasoning']")).toBeNull();
  search("auto");
  expect(row("Auto").getAttribute("aria-selected")).toBe("true");
  search("");

  // The model it would fall back to is not selected, so it can be picked by name.
  openClaudeModels();
  expect(row("Claude Opus 5.6").getAttribute("aria-selected")).toBe("false");
  act(() => row("Claude Opus 5.6").click());
  expect(change.mock.calls[0]?.slice(0, 2)).toEqual([claude, "claude-opus-5-6"]);

  render({ onSelectAuto: selectAuto, reasoningColumn: <div data-testid="reasoning" /> });
  expect(trigger().textContent).toContain("Opus 5.6");
  expect(effort()).not.toBeNull();
  expect(document.querySelector("[data-testid='reasoning']")).not.toBeNull();
});

const menu = (over: Partial<AutoModelMenu> = {}): AutoModelMenu => ({
  line: "Auto picked Opus 5.6 · High for design work",
  reason: "It's preferred for this kind of work",
  onPick: true,
  grown: false,
  routes: [
    { instanceId: ProviderInstanceId.make("signed-out"), model: "gpt-6" },
    { instanceId: claude, model: "claude-sonnet-5-6" },
  ],
  ...over,
});
const line = () => document.querySelector<HTMLElement>("[data-model-picker-auto]");
const tag = () => document.querySelector("[data-auto-model-tag]");
const dot = () => document.querySelector("[data-auto-model-grown]");

it("heads the menu of a chat Auto started with what it picked and could have picked", () => {
  render({ autoMenu: menu(), autoTag: true });
  expect(tag()?.textContent).toBe("Auto");
  expect(trigger().getAttribute("aria-label")).toBe(
    "Claude Opus 5.6, Effort: High, picked by Auto",
  );
  expect(line()?.textContent).toBe("Auto picked Opus 5.6 · High for design work");
  // A model this user cannot start is left out; the usual list follows, unchanged.
  expect(names()).toEqual(["Claude Sonnet 5.6", "Claude Opus 5.6", "Claude Sonnet 5.6"]);
  act(() => rows()[0]!.click());
  expect(change.mock.calls[0]?.slice(0, 2)).toEqual([claude, "claude-sonnet-5-6"]);

  search("opus");
  expect(line()).toBeNull();
  expect(names()).toEqual(["Claude Opus 5.6"]);
  search("");
  expect(names()).toHaveLength(3);
  act(() => document.querySelector<HTMLButtonElement>('button[aria-label="Favorites"]')!.click());
  expect(names()).toEqual([]);
});

it("drops the tag from the second prompt on, and still says in the menu what Auto picked", () => {
  render({ autoMenu: menu() });
  expect(tag()).toBeNull();
  expect(trigger().getAttribute("aria-label")).toBe("Claude Opus 5.6, Effort: High");
  expect(line()?.textContent).toBe("Auto picked Opus 5.6 · High for design work");
});

it("keeps what it opened with while a pick's effort is set, and drops the tag after a switch", () => {
  render({ autoMenu: menu() });
  render({ model: "claude-sonnet-5-6", autoMenu: menu({ onPick: false, routes: [] }) });
  expect(tag()).toBeNull();
  expect(names()[0]).toBe("Claude Sonnet 5.6");
  expect(names()).toHaveLength(3);
});

it("points at a stronger model with a dot and the line, not with more rows", () => {
  render({
    autoMenu: menu({
      grown: true,
      line: "This has grown: Sonnet 5.6 would suit it better",
      reason: null,
    }),
  });
  expect(dot()).not.toBeNull();
  expect(line()?.textContent).toBe("This has grown: Sonnet 5.6 would suit it better");
  // Seen: the dot goes at once, and the line stays while this menu is open.
  render({ autoMenu: menu() });
  expect(dot()).toBeNull();
  expect(line()?.textContent).toBe("This has grown: Sonnet 5.6 would suit it better");
});

it("shows nothing of Auto in a chat that did not start on it, or while comparing", () => {
  render({ autoMenu: null });
  expect([tag(), line(), dot()]).toEqual([null, null, null]);
  render({ autoMenu: menu({ grown: true }), selectedModels: [] });
  expect([tag(), dot()]).toEqual([null, null]);
});
