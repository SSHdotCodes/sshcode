// @vitest-environment jsdom
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { it, expect, vi } from "vite-plus/test";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { receiveWindowMessage } from "~/chatWindow/windowMessages";
import { CliCommandSettingsRow } from "./CliCommandSettingsRow";
vi.mock("./settingsLayout", () => ({
  SettingsRow: ({ description, control }: { description: ReactNode; control: ReactNode }) => (
    <div>
      {description}
      {control}
    </div>
  ),
}));
it.each([true, false])("hides the path to the desktop launcher (shadowed %s)", async (shadowed) => {
  const cliCommand = {
    getState: async () => ({
      supported: true,
      installedPath: "/zuqbin/sshcode",
      onPath: true,
      ...(shadowed ? { shadowedBy: "/zuqother/sshcode" } : {}),
    }),
    uninstall: vi.fn().mockResolvedValue({ supported: true, installedPath: null, onPath: false }),
  };
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("desktopBridge", { cliCommand });
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  const node = document.createElement("div");
  const root = createRoot(node);
  try {
    await act(async () => root.render(<CliCommandSettingsRow />));
    expect(node.textContent).toContain(shadowed ? "/zuqother/sshcode" : "/zuqbin/sshcode");
    await act(async () =>
      receiveWindowMessage({ type: "settings", patch: { screenRecordingPrivacy: true } }),
    );
    expect(node.textContent).not.toMatch(/zuq/i);
    await act(async () => node.querySelector("button")!.click());
    expect(cliCommand.uninstall).toHaveBeenCalledOnce();
    expect(node.textContent).toContain("Install");
  } finally {
    await act(async () => root.unmount());
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    vi.unstubAllGlobals();
  }
});
