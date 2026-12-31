// @vitest-environment jsdom
import { BrowserImportWizard } from "./BrowserImportWizard";
import { type BrowserProfile, DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act, type ReactNode, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const h = vi.hoisted(() => ({
  desktop: true,
  clearServer: vi.fn(),
  clearCookies: vi.fn(),
  clearCache: vi.fn(),
  serverBrowsers: [] as ReadonlyArray<string>,
  settings: {} as Record<string, unknown>,
  settingsListeners: new Set<() => void>(),
  toast: vi.fn(),
  update: vi.fn(),
}));
vi.mock("../ui/toast", () => ({ toastManager: { add: h.toast } }));
vi.mock("../../env", () => ({
  get isElectron() {
    return h.desktop;
  },
}));
vi.mock("../preview/previewBridge", () => ({
  previewBridge: {
    clearCookies: h.clearCookies,
    clearCache: h.clearCache,
    listBrowserImportSources: async () => [],
  },
}));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({
    environments: [
      { environmentId: "desk", label: "Desk" },
      { environmentId: "tower", label: "Tower" },
    ],
    isReady: true,
  }),
  usePrimaryEnvironment: () => null,
  usePrimaryEnvironmentId: () => null,
}));
vi.mock("../../state/entities", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/entities")>()),
  useServerConfigs: () =>
    new Map(
      h.serverBrowsers.map((id) => [
        id,
        { environment: { capabilities: { serverBrowser: true } } },
      ]),
    ),
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => h.clearServer }));
vi.mock("../../hooks/useSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../hooks/useSettings")>()),
  getClientSettings: () => h.settings,
  useClientSettings: (selector?: (settings: unknown) => unknown) => {
    const settings = useSyncExternalStore(
      (listener) => {
        h.settingsListeners.add(listener);
        return () => h.settingsListeners.delete(listener);
      },
      () => h.settings,
    );
    return selector ? selector(settings) : settings;
  },
  useClientSettingsHydrated: () => true,
  usePrimarySettingsAvailable: () => true,
  useUpdatePrimarySettings: () => h.update,
}));
vi.mock("./settingsLayout", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./settingsLayout")>()),
  SettingsPageContainer: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("./ProjectDefaultsSettings", () => ({ AgentBrowserAccessRow: () => null }));
vi.mock("./SettingsScopeContext", () => ({
  useSettingsScope: () => ({
    scope: { kind: "all", environmentIds: [] },
    search: {},
    environment: null,
    environments: [],
    target: null,
    connectedEnvironments: [],
    targets: [],
  }),
  useOptionalSettingsScope: () => null,
}));

import { IntegrationsSettingsPanel } from "./IntegrationsSettings";

const work: BrowserProfile = { id: "profile-work", name: "Work", kind: "persistent" };

let root: Root;
beforeEach(() => {
  h.desktop = true;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Element.prototype.getAnimations = () => [];
  h.settings = { ...DEFAULT_CLIENT_SETTINGS, browserProfiles: [work] };
  h.serverBrowsers = [];
  h.clearServer.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  h.clearCookies.mockReset().mockResolvedValue(undefined);
  h.clearCache.mockReset().mockResolvedValue(undefined);
  h.toast.mockReset();
  h.update.mockReset();
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const press = (role: string, text: string) =>
  act(async () =>
    [...document.querySelectorAll<HTMLElement>(role)]
      .find((element) => element.textContent === text)!
      .click(),
  );
async function choose(item: string) {
  await act(async () => root.render(<IntegrationsSettingsPanel />));
  await act(async () =>
    document.querySelector<HTMLElement>('[aria-label="Work options"]')!.click(),
  );
  await press('[role="menuitem"]', item);
}
const dialog = () => document.querySelector('[role="alertdialog"]')?.textContent;

it("lets a web client choose the integrated browser once a computer offers it", async () => {
  h.desktop = false;
  const click = (label: string) =>
    act(async () => document.querySelector<HTMLElement>(`[aria-label="${label}"]`)!.click());
  await act(async () => root.render(<IntegrationsSettingsPanel />));
  await click("Open links in");
  expect(document.querySelector('[role="option"]')).toBeNull();
  await click("Auto-show floating preview");
  expect(h.update).not.toHaveBeenCalled();
  h.serverBrowsers = ["remote"];
  await act(async () => root.render(<IntegrationsSettingsPanel />));
  await click("Default browser zoom");
  expect(document.querySelector('[role="option"]')).toBeNull();
  await click("Auto-show floating preview");
  expect(h.update).toHaveBeenCalledWith({ browserAutoShowFloatingPreview: false });
  await click("Open links in");
  await press('[role="option"]', "SSHCode");
  expect(h.update).toHaveBeenCalledWith({ browserLinkTarget: "app" });
  await click("Default browser viewport");
  expect(document.querySelectorAll('[role="option"]').length).toBeGreaterThan(1);
});

it("asks before it signs a profile out of its sites", async () => {
  await choose("Clear cookies and cache");
  expect(h.clearCookies).not.toHaveBeenCalled();
  expect(dialog()).toContain("Clear “Work”’s cookies and cache?");
  expect(dialog()).not.toContain("Server browser tabs");

  await press("button", "Clear data");
  expect(h.clearCookies.mock.calls).toEqual([
    ["desk", "profile-work"],
    ["tower", "profile-work"],
  ]);
});

it("says that open server browser tabs close", async () => {
  h.serverBrowsers = ["tower"];
  await choose("Clear cookies and cache");
  expect(dialog()).toContain(
    "You are signed out of its sites. Server browser tabs open in this profile close now.",
  );
});

it("names the computer whose copy could not be cleared, and why", async () => {
  h.serverBrowsers = ["desk", "tower"];
  h.clearServer.mockImplementation(async ({ environmentId }: { environmentId: string }) =>
    environmentId === "tower"
      ? AsyncResult.failure(Cause.fail(new Error("The browser did not answer.")))
      : AsyncResult.success(undefined),
  );
  await choose("Clear cookies and cache");
  await press("button", "Clear data");
  expect(h.toast).toHaveBeenCalledWith({
    type: "error",
    title: "Could not clear Work's data",
    data: {
      whenNamesHidden: {
        title: expect.stringMatching(/^Could not clear Account [a-z0-9]{7}.s data$/),
        description: "Profile data could not be cleared.",
      },
    },
    description: "Tower: The browser did not answer.",
  });
});

it("says which computer keeps a profile from being removed", async () => {
  h.serverBrowsers = ["tower"];
  h.clearServer.mockResolvedValue(
    AsyncResult.failure(Cause.fail(new Error("Tower is not connected."))),
  );
  await choose("Remove profile and data");
  await press("button", "Remove profile");
  expect(dialog()).toContain("Profile data could not be deleted. Tower is not connected.");
  expect(h.update).not.toHaveBeenCalled();
});

it.each([
  ["Clear cookies and cache", "Clear “Work”’s cookies and cache?"],
  ["Remove profile and data", "Remove “Work”?"],
])("keeps the profile's name while the %s question fades out", async (item, question) => {
  await choose(item);
  Element.prototype.getAnimations = () => [
    { finished: new Promise<Animation>(() => undefined) } as Animation,
  ];
  await press("button", "Cancel");
  expect(dialog()).toContain(question);
});

it("a default size over the limit becomes the nearest one allowed, not the old one", async () => {
  h.settings.browserDefaultViewport = { _tag: "freeform", width: 1280, height: 2400 };
  h.update.mockImplementation((patch: object) => {
    h.settings = { ...h.settings, ...patch };
    for (const listener of h.settingsListeners) listener();
  });
  const type = async (side: "width" | "height", text: string) => {
    const field = document.querySelector<HTMLInputElement>(
      `[aria-label="Default viewport ${side}"]`,
    )!;
    await act(async () => {
      field.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, text);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => field.blur());
    return field.value;
  };
  await act(async () => root.render(<IntegrationsSettingsPanel />));
  // 3840 on a side and 3840 × 2160 pixels in all are the most.
  expect(await type("width", "3840")).toBe("3456");
  expect(h.settings.browserDefaultViewport).toEqual({
    _tag: "freeform",
    width: 3456,
    height: 2400,
  });
  expect(await type("width", "3840")).toBe("3456");
  expect(await type("height", "5")).toBe("240");
  expect(await type("width", "9000")).toBe("3840");
});

it("changes a profile name in an open confirmation, its closing animation and the rename field without committing an alias", async () => {
  await choose("Clear cookies and cache");
  const privacy = (hidden: boolean) =>
    act(async () => {
      h.settings = { ...h.settings, screenRecordingPrivacy: hidden };
      for (const listener of h.settingsListeners) listener();
    });
  await privacy(true);
  expect(dialog()).not.toContain("Work");
  expect(document.querySelector('[aria-label="Work options"]')).toBeNull();
  expect([...document.querySelectorAll("input")].map((input) => input.value)).not.toContain("Work");
  await privacy(false);
  expect(dialog()).toContain("Work");
  Element.prototype.getAnimations = () => [
    { finished: new Promise<Animation>(() => undefined) } as Animation,
  ];
  await press("button", "Clear data");
  await privacy(true);
  expect(dialog()).not.toContain("Work");
  expect(h.clearCookies.mock.calls).toEqual([
    ["desk", "profile-work"],
    ["tower", "profile-work"],
  ]);
  expect(h.update).not.toHaveBeenCalled();
});

it("uses real browser profiles while concealing their names and skipped sites during import", async () => {
  const target = { id: "profile-test", name: "Zuqtarget" };
  const onImport = vi.fn().mockResolvedValue({
    kind: "imported",
    imported: 3,
    skipped: 2,
    skippedDomains: ["zuqsite.invalid"],
    targetName: target.name,
  });
  await act(async () =>
    root.render(
      <BrowserImportWizard
        source={{
          id: "helium",
          name: "Helium",
          profiles: [
            { directory: "qa", name: "Zuqsource" },
            { directory: "qa2", name: "Zuqother" },
          ],
        }}
        destinationEnvironmentName="Computer"
        targetProfiles={[target]}
        canCreateProfile={false}
        onImport={onImport}
        onRefreshSource={vi.fn()}
        onOpenFullDiskAccessSettings={vi.fn()}
        onClose={vi.fn()}
      />,
    ),
  );
  expect(document.body.textContent).toContain("Zuqsource");
  await act(async () => {
    h.settings = { ...h.settings, screenRecordingPrivacy: true };
    for (const listener of h.settingsListeners) listener();
  });
  expect(document.body.textContent).not.toMatch(/zuq/i);
  expect(document.body.textContent).toContain("Helium");
  await press("button", "Import");
  expect(onImport).toHaveBeenCalledWith({
    sourceProfileDirectory: "qa",
    target: { kind: "existing", profileId: target.id, name: target.name },
  });
  expect(document.body.textContent).toContain("Imported");
  expect(document.body.textContent).not.toMatch(/zuq/i);
});
