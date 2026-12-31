// @vitest-environment jsdom
import { EnvironmentId, UsageLimitSourceId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { it, expect, beforeEach, afterEach, vi } from "vite-plus/test";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { receiveWindowMessage } from "~/chatWindow/windowMessages";
import { ChatGptAccountPicker } from "./ChatGptAccountPicker";
import { UsageProviderSettings } from "./UsageProviderSettings";
const update = vi.hoisted(() => vi.fn());
vi.mock("@effect/atom-react", async (original) => ({
  ...(await original<typeof import("@effect/atom-react")>()),
  useAtomValue: () => null,
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    configValueAtom: () => null,
    updateSettings: "update",
    refreshProviders: "refresh",
  },
}));
vi.mock("../../hooks/useSettings", async (original) => ({
  ...(await original<typeof import("../../hooks/useSettings")>()),
  useUpdateEnvironmentSettings: () => update,
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("./settingsLayout", () => ({
  SettingsSection: ({ children }: { children: ReactNode }) => <section>{children}</section>,
  SettingsRow: ({
    title,
    description,
    control,
  }: {
    title: ReactNode;
    description: ReactNode;
    control: ReactNode;
  }) => (
    <div>
      {title}
      {description}
      {control}
    </div>
  ),
}));
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Element.prototype.getAnimations = () => [];
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  vi.unstubAllGlobals();
});
const hide = () =>
  act(async () =>
    receiveWindowMessage({ type: "settings", patch: { screenRecordingPrivacy: true } }),
  );
const press = (text: string) =>
  act(async () =>
    [...document.querySelectorAll("button")].find((el) => el.textContent?.trim() === text)!.click(),
  );
it("selects the original saved sign-in when its displayed name is private", async () => {
  const onSelect = vi.fn();
  const id = "chatgpt-profile:qa";
  await act(async () =>
    root.render(
      <ChatGptAccountPicker
        open
        methods={[{ id, name: "Zuqperson", type: "agent", description: null }]}
        stopsChats={false}
        onSelect={onSelect}
        onClose={vi.fn()}
      />,
    ),
  );
  expect(document.body.textContent).toContain("Zuqperson");
  await hide();
  expect(document.body.textContent).not.toMatch(/zuq/i);
  await press("Continue with ChatGPT");
  expect(onSelect).toHaveBeenCalledWith(id);
});
it("conceals hub addresses and names through removal and preserves the source id", async () => {
  await act(async () =>
    root.render(
      <UsageProviderSettings
        environmentId={EnvironmentId.make("test")}
        environmentLabel="Computer"
        sources={{
          [UsageLimitSourceId.make("qa")]: {
            kind: "cliproxy",
            label: "Zuqhub",
            url: "https://zuqhost.invalid",
            managementKey: "",
            enabled: true,
          },
        }}
        cursorKeychainUsageEnabled={false}
        readOnly={false}
      />,
    ),
  );
  expect(document.body.textContent).toContain("zuqhost.invalid");
  await press("Remove");
  expect(document.body.textContent).toContain("Remove Zuqhub?");
  await hide();
  expect(document.body.textContent).not.toMatch(/zuq/i);
  await press("Remove hub");
  expect(update).toHaveBeenCalledWith({ usageLimitSources: { qa: null } });
});
