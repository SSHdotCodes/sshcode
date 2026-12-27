// @vitest-environment jsdom
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import {
  act,
  type ComponentProps,
  Fragment,
  type ReactNode,
  type Ref,
  useImperativeHandle,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { deriveProviderInstanceEntries } from "../../providerInstances";
import { ProviderModelPicker } from "./ProviderModelPicker";

const skydive = vi.hoisted(() => ({ open: vi.fn() }));
const list = vi.hoisted(() => ({ scrollToOffset: vi.fn(async () => {}) }));
vi.mock("../macApps/useMacApp", () => ({
  useMacApp: () => ({
    status: { id: "skydive", name: "Skydive", running: false, iconDataUrl: null },
    open: skydive.open,
  }),
}));
vi.mock("@legendapp/list/react", () => ({
  LegendList: ({
    ref,
    data,
    renderItem,
  }: {
    readonly ref: Ref<object>;
    readonly data: readonly string[];
    readonly renderItem: (row: { item: string; index: number }) => ReactNode;
  }) => {
    useImperativeHandle(ref, () => ({
      getState: () => undefined,
      getScrollableNode: () => null,
      scrollIndexIntoView: async () => {},
      scrollToOffset: list.scrollToOffset,
    }));
    return data.map((item, index) => <Fragment key={item}>{renderItem({ item, index })}</Fragment>);
  },
}));

const codex = ProviderInstanceId.make("codex");
const provider: ServerProvider = {
  instanceId: codex,
  driver: ProviderDriverKind.make("codex"),
  displayName: "Codex",
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-17T00:00:00.000Z",
  models: [
    { slug: "gpt-6.3-sol", name: "GPT-6.3 Sol", isCustom: false, capabilities: null },
    { slug: "gpt-6.3-luna", name: "GPT-6.3 Luna", isCustom: false, capabilities: null },
  ],
  slashCommands: [],
  skills: [],
};
const change = vi.fn();
const openChange = vi.fn();

let host: HTMLDivElement;
let root: Root;

async function render(
  props: Partial<ComponentProps<typeof ProviderModelPicker>> = {},
  snapshot: ServerProvider = provider,
) {
  await act(async () =>
    root.render(
      <ProviderModelPicker
        environmentId={null}
        activeInstanceId={codex}
        model="gpt-6.3-sol"
        lockedProvider={null}
        instanceEntries={deriveProviderInstanceEntries([snapshot])}
        modelOptionsByInstance={new Map([[codex, snapshot.models]])}
        onInstanceModelChange={change}
        onOpenChange={openChange}
        open
        {...props}
      />,
    ),
  );
}
const field = () =>
  document.querySelector<HTMLInputElement>('input[placeholder="Search models…"]')!;
const rows = () => [...document.querySelectorAll<HTMLElement>("[role='option']")];
const names = () =>
  rows().map((row) => row.querySelector(".text-xs.font-medium")?.textContent ?? "");
const search = (query: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(), query);
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });
const press = (key: string, options: KeyboardEventInit = {}) =>
  act(async () => {
    field().dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options }),
    );
  });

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

const orchard: ServerProvider = {
  ...provider,
  instanceId: ProviderInstanceId.make("orchard"),
  driver: ProviderDriverKind.make("orchard"),
  displayName: "Orchard",
  models: [
    { slug: "plum", name: "Plum", isCustom: false, capabilities: null },
    { slug: "pear", name: "Winter Pear", isCustom: false, capabilities: null },
  ],
};
function showOrchard(
  props: Partial<ComponentProps<typeof ProviderModelPicker>> = {},
  snapshot = orchard,
) {
  return render(
    {
      activeInstanceId: snapshot.instanceId,
      model: "pear",
      accountSession: "running",
      modelOptionsByInstance: new Map([[snapshot.instanceId, snapshot.models]]),
      ...props,
    },
    snapshot,
  );
}

it("shows a running chat's missing model until the catalog recovers", async () => {
  await showOrchard({}, { ...orchard, models: orchard.models.slice(0, 1) });
  expect(host.textContent).toMatch(/pear.*Unavailable/i);
  await showOrchard();
  expect(host.textContent).toContain("Winter Pear");
  expect(host.textContent).not.toContain("Unavailable");
});

it("keeps an unavailable placeholder visible without letting Enter pick it", async () => {
  const available = orchard.models.slice(0, 1);
  const options = [...available, { slug: "pear", name: "Winter Pear", isUnavailable: true }];
  await showOrchard(
    { modelOptionsByInstance: new Map([[orchard.instanceId, options]]) },
    { ...orchard, models: available },
  );
  await search("pear");
  expect(names()).toEqual(["Winter Pear"]);
  await press("ArrowDown");
  await press("Enter");
  expect(change).not.toHaveBeenCalled();
  await showOrchard();
  await press("ArrowDown");
  await press("Enter");
  expect(change).toHaveBeenCalledOnce();
});

it("does not offer a signed-out account's cached models for a new chat", async () => {
  await showOrchard({ accountSession: "new" }, { ...orchard, auth: { status: "unauthenticated" } });
  await search("plum");
  await press("ArrowDown");
  await press("Enter");
  expect(change).not.toHaveBeenCalled();
  await showOrchard({ accountSession: "new" });
  await press("ArrowDown");
  await press("Enter");
  expect(change).toHaveBeenCalledOnce();
});

it.each([
  {
    options: [
      { id: "effort", value: "high" },
      { id: "fastMode", value: true },
    ],
  },
  { options: undefined },
])("keeps the current options %j only when picking the same model again", async ({ options }) => {
  await showOrchard({ activeModelOptions: options, accountSession: "new" });
  await search("pear");
  expect(names()).toEqual(["Winter Pear"]);
  await press("ArrowDown");
  await press("Enter");
  expect(change).toHaveBeenLastCalledWith(
    orchard.instanceId,
    "pear",
    options ?? [],
    false,
    undefined,
  );
  await search("plum");
  await act(async () => rows()[0]!.click());
  expect(change).toHaveBeenLastCalledWith(orchard.instanceId, "plum", undefined, false, undefined);
});

it.each(["Snowdrop", "Frost Pear", "WinterPear"])(
  "finds a model by %s and picks its current id",
  async (query) => {
    await showOrchard(
      { isComposerOwned: true },
      {
        ...orchard,
        models: [
          orchard.models[0]!,
          { ...orchard.models[1]!, shortName: "Snowdrop", aliases: ["Frost Pear"] },
        ],
      },
    );
    expect(host.textContent).toContain("Snowdrop");
    await search(query);
    expect(names()).toEqual(["Winter Pear"]);
    await press("ArrowDown");
    await press("Enter");
    expect(change.mock.calls[0]?.slice(0, 2)).toEqual([orchard.instanceId, "pear"]);
  },
);

it("opens Skydive with Enter as with a click", async () => {
  await render();
  await search("skydive");
  expect(names()).toEqual(["Skydive"]);
  await press("ArrowDown");
  await press("Enter");
  expect(skydive.open).toHaveBeenCalledOnce();
  expect(change).not.toHaveBeenCalled();
  expect(openChange).toHaveBeenLastCalledWith(false);
});

it("picks a model once on double click while the picker stays open for effort", async () => {
  await render({ reasoningColumn: <div>Effort</div> });
  await search("luna");
  expect(names()).toEqual(["GPT-6.3 Luna"]);
  for (const detail of [1, 2]) {
    await act(async () => {
      rows()[0]!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail }));
    });
  }
  expect(change).toHaveBeenCalledOnce();
  expect(change).toHaveBeenCalledWith(codex, "gpt-6.3-luna", undefined, false, undefined);

  await search("sol");
  await act(async () => rows()[0]!.click());
  expect(change).toHaveBeenCalledTimes(2);
});

it("does not keep picking the highlighted model when Enter is held", async () => {
  await render({ reasoningColumn: <div>Effort</div> });
  await search("luna");
  await press("ArrowDown");
  await press("Enter");
  await press("Enter", { repeat: true });
  expect(change).toHaveBeenCalledOnce();
});

it("picks nothing with Enter when no model matches", async () => {
  await render();
  await search("luna");
  expect(names()).toEqual(["GPT-6.3 Luna"]);
  await press("ArrowDown");
  await search("lunaxyz");
  expect(names()).toEqual([]);
  await press("Enter");
  expect(change).not.toHaveBeenCalled();
});

it("does not pick a model of a harness that is not ready with Enter", async () => {
  await render({}, { ...provider, status: "error", message: "Codex is signed out." });
  await act(async () =>
    document.querySelector<HTMLButtonElement>('button[aria-label="OpenAI"]')!.click(),
  );
  await press("ArrowDown");
  expect(rows()[0]?.getAttribute("aria-disabled")).toBe("true");
  await press("Enter");
  expect(change).not.toHaveBeenCalled();
});

it("leaves an Enter that confirms a conversion to the typing", async () => {
  await render();
  await search("luna");
  await press("ArrowDown");
  await press("Enter", { isComposing: true });
  expect(change).not.toHaveBeenCalled();
  await press("Enter");
  expect(change).toHaveBeenCalledOnce();
});

it("starts at the top again when a search or another company replaces the rows", async () => {
  await render();
  list.scrollToOffset.mockClear();
  await render();
  expect(list.scrollToOffset).not.toHaveBeenCalled();

  // The list keeps its place through new rows, and the first match would be out of sight.
  await search("gpt");
  expect(list.scrollToOffset).toHaveBeenCalledExactlyOnceWith({ offset: 0, animated: false });
  await search("gpt-6.3 l");
  expect(list.scrollToOffset).toHaveBeenCalledTimes(2);
  await search("");
  list.scrollToOffset.mockClear();
  const company = document.querySelector<HTMLButtonElement>('button[aria-label="OpenAI"]')!;
  const favorites = document.querySelector<HTMLButtonElement>('button[aria-label="Favorites"]')!;
  await act(async () => (company.ariaPressed === "true" ? favorites : company).click());
  expect(list.scrollToOffset).toHaveBeenCalledOnce();
});
