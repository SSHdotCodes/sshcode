// @vitest-environment jsdom
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type ProviderOptionSelection,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const h = vi.hoisted(() => ({
  settings: [] as Array<Record<string, unknown>>,
  update: vi.fn(),
  unavailable: null as string | null,
  unavailableOn: null as string | null,
}));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn(), Link: () => null }));
vi.mock("./useScopedSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./useScopedSettings")>()),
  useScopedSettings: (select?: (settings: unknown) => unknown) => {
    const settings = {
      ...h.settings[0],
      workflowsBeta: h.settings[0]!.workflowsBeta === true,
    };
    return select ? select(settings) : settings;
  },
  useUpdateScopedSettings: () => h.update,
  useScopedSettingsWriteAllowed: () => true,
}));
vi.mock("./SettingsScopeContext", () => ({
  useSettingsScope: () => {
    const targets = h.settings.map((settings, index) => ({
      environmentId: `computer-${index}`,
      projectId: null,
      settings,
    }));
    const environments = targets.map(({ environmentId, settings }) => ({
      environmentId,
      label: environmentId,
      serverConfig: {
        settings,
        environment: { capabilities: { bots: true } },
        providers: [
          {
            instanceId: ProviderInstanceId.make("codex"),
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            installed: true,
            version: "1.0.0",
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-01-01T00:00:00.000Z",
            models: ["gpt-6", "other"].map((slug) => ({
              slug,
              name: slug,
              isCustom: false,
              capabilities: {
                optionDescriptors: [
                  {
                    type: "select",
                    id: "effort",
                    label: "Effort",
                    options: ["low", "high"].map((id) => ({ id, label: id })),
                  },
                  { type: "boolean", id: "fast", label: "Fast" },
                ],
              },
            })),
            slashCommands: [],
            skills: [],
          },
        ],
      },
    }));
    return {
      scope: { kind: "all", environmentIds: targets.map((target) => target.environmentId) },
      environment: environments[0],
      environments,
      connectedEnvironments: environments,
      targets,
      target: targets[0],
    };
  },
}));
vi.mock("./useScopedModelAvailability", async (importOriginal) => {
  const { useScopedModelDisabledReason } =
    await importOriginal<typeof import("./useScopedModelAvailability")>();
  return {
    useScopedModelDisabledReason: (...input: Parameters<typeof useScopedModelDisabledReason>) => {
      const reason = useScopedModelDisabledReason(...input);
      return (...args: Parameters<typeof reason>) =>
        h.unavailable ??
        (args[2] !== undefined && args[2].environmentId === h.unavailableOn
          ? "This model is unavailable on Cellar."
          : reason(...args));
    },
  };
});
vi.mock("../bots/useBots", () => ({
  useBotPresence: () => ({ avatarState: "idle", status: { kind: "idle", label: "Ready" } }),
  useEnvironmentBots: (environmentId: string) => ({
    list: h.settings[Number(environmentId.slice("computer-".length))]!.testBots ?? [],
    active: false,
  }),
  useBotsRuntime: () => ({ byBotId: new Map() }),
  useCanEditBots: () => true,
}));
vi.mock("../bots/BotAvatar", () => ({ BotAvatar: () => null }));
vi.mock("../bots/botRequests", () => ({ openBotSheet: vi.fn() }));
vi.mock("./ProjectDefaultsSettings", () => ({ ProjectDefaultsSettings: () => null }));
vi.mock("../chat/ProviderModelPicker", () => ({
  ProviderModelPicker: (props: {
    triggerLabel?: string;
    triggerAriaLabel?: string;
    onInstanceModelChange: (id: ProviderInstanceId, model: string) => void;
  }) => (
    <button
      data-picker={props.triggerAriaLabel ?? "Text generation"}
      onClick={() => props.onInstanceModelChange(ProviderInstanceId.make("codex"), "gpt-6")}
    >
      {props.triggerLabel}
    </button>
  ),
}));
vi.mock("../chat/TraitsPicker", () => ({
  TraitsPicker: ({
    modelOptions,
    onModelOptionsChange,
  }: {
    modelOptions?: readonly ProviderOptionSelection[];
    onModelOptionsChange: (options: readonly ProviderOptionSelection[]) => void;
  }) => (
    <button
      data-fast
      onClick={() => onModelOptionsChange([...(modelOptions ?? []), { id: "fast", value: true }])}
    >
      Fast
    </button>
  ),
}));
vi.mock("./settingsLayout", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./settingsLayout")>()),
  SettingsPageContainer: ({ children }: { children: ReactNode }) => <main>{children}</main>,
  SettingsSection: (props: { title: string; children: ReactNode }) => (
    <section>
      <h2>{props.title}</h2>
      {props.children}
    </section>
  ),
  SettingsRow: (props: { control?: ReactNode; children?: ReactNode }) => (
    <div>
      {props.control}
      {props.children}
    </div>
  ),
}));

import { openBotSheet } from "../bots/botRequests";
import { BotsSettings } from "./BotsSettings";
import { GeneralSettingsPanel } from "./SettingsPanels";
import { SourceControlWritingSettingsSection } from "./SourceControlWritingSettings";
import { planScopedSettingsPatch } from "./scopedSettings";
import { resolveSettingsScope } from "./settingsScope";

let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  h.update.mockReset();
  h.unavailable = null;
  h.unavailableOn = null;
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

async function show(node: ReactNode, ...changes: Array<Record<string, unknown>>) {
  h.settings = changes.map((change) => ({ ...DEFAULT_UNIFIED_SETTINGS, ...change }));
  await act(async () => root.render(node));
}
const switchNamed = (name: string) =>
  document.querySelector<HTMLElement>(`[role="switch"][aria-label="${name}"]`)!;

it("shows Workflows as mixed when only another computer has it on", async () => {
  await show(<GeneralSettingsPanel />, { workflowsBeta: null }, { workflowsBeta: true });
  expect(switchNamed("Workflows").getAttribute("aria-checked")).toBe("mixed");
  await act(async () => switchNamed("Workflows").click());
  expect(h.update).toHaveBeenLastCalledWith({ workflowsBeta: true });
});

it("shows Workflows as off when it was never chosen on one computer and is off on another", async () => {
  await show(<GeneralSettingsPanel />, { workflowsBeta: null }, { workflowsBeta: false });
  expect(switchNamed("Workflows").getAttribute("aria-checked")).toBe("false");
});

it("shows Bots as mixed when only another computer has them on", async () => {
  await show(<BotsSettings />, { bots: { enabled: false } }, { bots: { enabled: true } });
  expect(switchNamed("Bots").getAttribute("aria-checked")).toBe("mixed");
  await act(async () => switchNamed("Bots").click());
  expect(h.update).toHaveBeenLastCalledWith({ bots: { enabled: true } });

  // Different bots on each computer are no difference in the switch.
  await show(
    <BotsSettings />,
    { bots: { enabled: true, list: [] } },
    { bots: { enabled: true, list: [{ id: "one" }] } },
  );
  expect(switchNamed("Bots").getAttribute("aria-checked")).toBe("true");
});

it("lists the bots of every selected computer, under its name", async () => {
  vi.mocked(openBotSheet).mockReset();
  await show(
    <BotsSettings />,
    { bots: { enabled: true }, testBots: [{ id: "one", name: "Ada", color: "blue" }] },
    { bots: { enabled: false }, testBots: [{ id: "off", name: "Hidden", color: "blue" }] },
    { bots: { enabled: true }, testBots: [{ id: "two", name: "Bob", color: "blue" }] },
  );
  const text = document.body.textContent;
  expect(text).toContain("Your bots on computer-0");
  expect(text).toContain("Ada");
  expect(text).toContain("Your bots on computer-2");
  expect(text).toContain("Bob");
  expect(text).not.toContain("Hidden");
  await act(async () => document.querySelector<HTMLElement>('[aria-label="Edit Bob"]')!.click());
  expect(openBotSheet).toHaveBeenCalledWith("computer-2", "two");

  await show(<BotsSettings />, { bots: { enabled: true } });
  expect(document.body.textContent).toContain("Your botsNo bots yet.");
});

const writer = "Use a separate source control writer model";
const selection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6" };

function savedSettings() {
  const computers = h.settings.map((settings, index) => ({
    environmentId: EnvironmentId.make(`computer-${index}`),
    label: `computer-${index}`,
    connection: { phase: "connected" as const },
    serverConfig: { settings: { ...DEFAULT_SERVER_SETTINGS, ...settings } },
  }));
  const plan = planScopedSettingsPatch(
    resolveSettingsScope({}, [], computers),
    computers,
    h.update.mock.lastCall![0],
  );
  return computers.map(({ environmentId, serverConfig }) => {
    const write = plan.serverWrites.find((item) => item.environmentId === environmentId);
    return write
      ? applyServerSettingsPatch(serverConfig.settings, write.patch)
      : serverConfig.settings;
  });
}

const review = "Use a separate review guide model";
const handoff = "Choose the handoff brief writer";
const writers = [
  [writer, "sourceControlWriterModelSelection", "Source control writer model"],
  [review, "reviewGuideModelSelection", "Review guide model"],
  [handoff, "handoffBriefModelSelection", "Handoff brief writer"],
] as const;

it.each(writers)("starts with each computer's own model when enabling %s", async (name, key) => {
  const other = { ...selection, model: "other" };
  const first = { reviewGuidesEnabled: true, textGenerationModelSelection: selection };
  const second = { reviewGuidesEnabled: true, textGenerationModelSelection: other };
  const page = (id = "off") =>
    name === handoff ? (
      <GeneralSettingsPanel key={id} />
    ) : (
      <SourceControlWritingSettingsSection key={id} />
    );
  await show(page(), first, second);
  await act(async () => switchNamed(name).click());
  expect(savedSettings().map((settings) => settings[key])).toEqual([selection, other]);
  await show(page("mixed"), first, { ...first, [key]: other });
  await act(async () => switchNamed(name).click());
  expect(savedSettings().map((settings) => settings[key])).toEqual([selection, other]);
  await show(page("on"), { ...first, [key]: selection }, { ...second, [key]: other });
  expect(switchNamed(name).getAttribute("aria-checked")).toBe("true");
  await act(async () => switchNamed(name).click());
  expect(savedSettings().map((settings) => settings[key])).toEqual([null, null]);
});

it.each([
  ...writers,
  ["Text generation", "textGenerationModelSelection", "Text generation"] as const,
])("keeps each computer's options when reselecting a model for %s", async (name, key, label) => {
  const choices = ["high", "low"].map((value) => ({
    ...selection,
    options: [{ id: "effort", value }],
  }));
  await show(
    name === handoff || name === "Text generation" ? (
      <GeneralSettingsPanel />
    ) : (
      <SourceControlWritingSettingsSection />
    ),
    ...choices.map((choice) => ({ reviewGuidesEnabled: true, [key]: choice })),
  );
  await act(async () =>
    document.querySelector<HTMLButtonElement>(`[data-picker="${label}"]`)!.click(),
  );
  expect(savedSettings().map((settings) => settings[key])).toEqual(choices);
});

it("changes a text generation option without copying the first computer's effort", async () => {
  const choices = ["high", "low"].map((value) => ({
    textGenerationModelSelection: { ...selection, options: [{ id: "effort", value }] },
  }));
  await show(<GeneralSettingsPanel />, ...choices);
  await act(async () => document.querySelector<HTMLButtonElement>("[data-fast]")!.click());
  expect(savedSettings().map((settings) => settings.textGenerationModelSelection.options)).toEqual([
    [
      { id: "effort", value: "high" },
      { id: "fast", value: true },
    ],
    [
      { id: "effort", value: "low" },
      { id: "fast", value: true },
    ],
  ]);
});

it("does not offer one model's options for a different text generation model", async () => {
  await show(
    <GeneralSettingsPanel />,
    { textGenerationModelSelection: selection },
    { textGenerationModelSelection: { ...selection, model: "other" } },
  );
  expect(document.querySelector("[data-fast]")).toBeNull();
});

it("shows the source control writer model as mixed when only another computer has one", async () => {
  await show(
    <SourceControlWritingSettingsSection />,
    { sourceControlWriterModelSelection: null },
    { sourceControlWriterModelSelection: selection },
  );
  expect(switchNamed(writer).getAttribute("aria-checked")).toBe("mixed");
  expect(document.querySelector('[data-picker="Source control writer model"]')?.textContent).toBe(
    "Mixed",
  );
});

it("offers the handoff writers for all computers when only another computer has one", async () => {
  await show(
    <GeneralSettingsPanel />,
    { handoffBriefModelSelection: null },
    { handoffBriefModelSelection: selection },
  );
  expect(document.querySelector('[data-picker="Handoff brief writer"]')?.textContent).toBe("Mixed");
});

it("shows no handoff writer while briefs are off, even with a saved writer", async () => {
  await show(<GeneralSettingsPanel />, {
    handoffBriefEnabled: false,
    handoffBriefModelSelection: selection,
  });
  expect(document.body.textContent).toContain("No brief");
  expect(document.body.textContent).not.toContain("Model being left");
  await show(<GeneralSettingsPanel key="on" />, {
    handoffBriefEnabled: true,
    handoffBriefModelSelection: selection,
  });
  expect(switchNamed("Choose the handoff brief writer").getAttribute("aria-checked")).toBe("true");
});

it.each<[string, () => ReactNode]>([
  [writer, () => <SourceControlWritingSettingsSection />],
  ["Choose the handoff brief writer", () => <GeneralSettingsPanel />],
])("doesn't save a model that another selected computer can't run: %s", async (name, page) => {
  h.unavailable = "This model is unavailable on Tower.";
  await show(page(), {}, {});
  await act(async () => switchNamed(name).click());
  expect(h.update).not.toHaveBeenCalled();
});

it("turns a separate writer on where a model is ready, and off again from there", async () => {
  h.unavailableOn = "computer-1";
  const off = { sourceControlWriterModelSelection: null };
  await show(<SourceControlWritingSettingsSection />, off, off);
  await act(async () => switchNamed(writer).click());
  const change = h.update.mock.lastCall?.[0] as (
    settings: unknown,
    target: { environmentId: string; projectId: null },
  ) => object;
  const saved = (environmentId: string) => change({}, { environmentId, projectId: null });
  expect(saved("computer-0")).toMatchObject({
    sourceControlWriterModelSelection: { instanceId: "codex" },
  });
  expect(saved("computer-1")).toEqual({});

  await show(
    <SourceControlWritingSettingsSection key="mixed" />,
    { sourceControlWriterModelSelection: selection },
    off,
  );
  await act(async () => switchNamed(writer).click());
  expect(h.update).toHaveBeenLastCalledWith({ sourceControlWriterModelSelection: null });
});
