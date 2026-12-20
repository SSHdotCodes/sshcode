// @vitest-environment jsdom
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { ProviderModelPicker } from "./ProviderModelPicker";
import { getProviderSummary } from "../settings/providerStatus";
import { getAppModelOptionsForInstance } from "../../modelSelection";
import {
  applyProviderInstanceSettings,
  deriveProviderInstanceEntries,
} from "../../providerInstances";
import { act, Fragment, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

vi.mock("@legendapp/list/react", () => ({
  LegendList: ({
    data,
    renderItem,
  }: {
    readonly data: readonly string[];
    readonly renderItem: (row: { item: string; index: number }) => ReactNode;
  }) => data.map((item, index) => <Fragment key={item}>{renderItem({ item, index })}</Fragment>),
}));

const stepCode = ProviderInstanceId.make("stepCode");
const opencode = ProviderInstanceId.make("opencode");

function provider(
  instanceId: ProviderInstanceId,
  displayName: string,
  models: ServerProvider["models"],
): ServerProvider {
  return {
    instanceId,
    driver: ProviderDriverKind.make(instanceId),
    displayName,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-11-30T00:00:00.000Z",
    models,
    slashCommands: [],
    skills: [],
  };
}

const providers = [
  provider(opencode, "OpenCode", [
    {
      slug: "opencode-go/step-5",
      name: "Step 5",
      subProvider: "OpenCode Go",
      isCustom: false,
      capabilities: null,
    },
    {
      slug: "openrouter/stepfun/step-5",
      name: "Step 5",
      subProvider: "OpenRouter",
      isCustom: false,
      capabilities: null,
    },
  ]),
  provider(stepCode, "Step Code", [
    { slug: "default", name: "Step Code default", isCustom: false, capabilities: null },
    ...["step-3.7-flash", "step-3.5-flash-2603", "step-3.5-flash", "step-5", "step-5-preview"].map(
      (id) => ({
        slug: `step/${id}`,
        name: id,
        subProvider: "step",
        isCustom: false,
        capabilities: null,
      }),
    ),
  ]),
];
const settings = {
  ...DEFAULT_UNIFIED_SETTINGS,
  providerInstances: {
    ...DEFAULT_UNIFIED_SETTINGS.providerInstances,
    [opencode]: { driver: ProviderDriverKind.make("opencode"), config: { enabled: true } },
  },
};

it("lists detected Step Code models under StepFun and picks the plan ahead of OpenCode", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const change = vi.fn();
  const entries = applyProviderInstanceSettings(
    deriveProviderInstanceEntries(providers),
    settings,
    null,
  );
  const modelOptionsByInstance = new Map(
    entries.map((entry) => [entry.instanceId, getAppModelOptionsForInstance(settings, entry)]),
  );
  const render = (instanceId: ProviderInstanceId, model: string) =>
    act(() =>
      root.render(
        <ProviderModelPicker
          environmentId={null}
          activeInstanceId={instanceId}
          model={model}
          lockedProvider={null}
          instanceEntries={entries}
          modelOptionsByInstance={modelOptionsByInstance}
          onInstanceModelChange={change}
          open
        />,
      ),
    );
  const exact = (selector: string, text: string) =>
    [...document.querySelectorAll<HTMLElement>(selector)].find((item) => item.textContent === text);
  try {
    render(ProviderInstanceId.make("codex"), "gpt-6.1-sol");
    const maker = document.querySelector<HTMLButtonElement>('button[aria-label="StepFun"]');
    expect(maker).toBeDefined();
    act(() => maker!.click());
    const model = (name: string) =>
      exact("[role='option'] div", name)?.closest<HTMLElement>("[role='option']");
    for (const name of ["Step Code default", "Step 5", "Step 3.7 Flash", "Step 3.5 Flash"]) {
      expect(model(name), name).toBeDefined();
    }
    const choices = [...document.querySelectorAll('[role="option"]')];
    const five = choices.filter((row) => row.textContent?.includes("Step 5"));
    expect(five).toHaveLength(2);
    expect(five.filter((row) => row.textContent?.includes("Preview"))).toHaveLength(1);
    expect(choices.filter((row) => row.textContent?.includes("Step 3.5 Flash"))).toHaveLength(1);
    const search = document.querySelector<HTMLInputElement>('input[placeholder="Search models…"]')!;
    const setQuery = (query: string) =>
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          search,
          query,
        );
        search.dispatchEvent(new Event("input", { bubbles: true }));
      });
    for (const query of ["step-5", "Step 5"]) {
      setQuery(query);
      const first = document.querySelector("[role='option']");
      expect(first?.textContent).toContain("Step 5");
      expect(first?.textContent).toContain("Step Code");
    }
    setQuery("");
    act(() => model("Step 5")!.click());
    expect(change.mock.calls[0]?.slice(0, 2)).toEqual([stepCode, "step/step-5"]);

    render(stepCode, "step/step-5");
    expect(
      [...document.querySelectorAll("[data-model-picker-route-name]")].map(
        (row) => row.textContent,
      ),
    ).toEqual(["Step Code", "OpenCode Go", "OpenCode · OpenRouter"]);
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it.each([
  [{ status: "authenticated", canLogout: false, label: "Step Plan" }, "Authenticated · Step Plan"],
  [{ status: "authenticated", canLogout: false }, "Authenticated"],
] as const)("uses the optional Step Code plan name in provider status", (auth, headline) => {
  expect(getProviderSummary({ ...providers[1]!, auth }).headline).toBe(headline);
});
