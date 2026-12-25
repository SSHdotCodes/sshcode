// @vitest-environment jsdom
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const h = vi.hoisted(() => ({
  settings: [] as Array<Record<string, unknown>>,
  update: vi.fn(),
  unavailable: null as string | null,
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
            models: [{ slug: "gpt-6", name: "GPT 6", isCustom: false, capabilities: null }],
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
vi.mock("./useScopedModelAvailability", () => ({
  useScopedModelDisabledReason: () => () => h.unavailable,
}));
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
  ProviderModelPicker: (props: { triggerLabel?: string; triggerAriaLabel: string }) => (
    <span data-picker={props.triggerAriaLabel}>{props.triggerLabel}</span>
  ),
}));
vi.mock("../chat/TraitsPicker", () => ({ TraitsPicker: () => null }));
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

let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  h.update.mockReset();
  h.unavailable = null;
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

it.each<[string, () => ReactNode]>([
  [writer, () => <SourceControlWritingSettingsSection />],
  ["Choose the handoff brief writer", () => <GeneralSettingsPanel />],
])("doesn't save a model that another selected computer can't run: %s", async (name, page) => {
  h.unavailable = "This model is unavailable on Tower.";
  await show(page(), {}, {});
  await act(async () => switchNamed(name).click());
  expect(h.update).not.toHaveBeenCalled();
});
