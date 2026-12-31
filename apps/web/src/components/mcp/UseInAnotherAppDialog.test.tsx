// @vitest-environment jsdom
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { __setClientSettingsForTests, persistClientSettingsPatch } from "../../hooks/useSettings";
import { OTHER_MCP_APPS } from "./mcpApps";
import { Handoff } from "./UseInAnotherAppDialog";

const copy = vi.hoisted(() => vi.fn());
vi.mock("~/hooks/useCopyToClipboard", async (original) => ({
  ...(await original<typeof import("~/hooks/useCopyToClipboard")>()),
  useCopyToClipboard: () => ({ copyToClipboard: copy, isCopied: false }),
}));

it.each(["other", "codex"])(
  "keeps the computer out of the %s handoff but copies a working target",
  async (id) => {
    const app = OTHER_MCP_APPS.find((candidate) => candidate.id === id)!;
    const url = "https://marble.invalid/mcp";
    const value = app.handoff.kind === "commands" ? app.handoff.command(url) : url;
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => root.render(<Handoff app={app} mcpUrl={url} />));
      expect(host.textContent).toContain(value);
      await act(async () =>
        persistClientSettingsPatch({ screenRecordingPrivacy: true }, async () => {}),
      );
      expect(host.textContent).not.toContain("marble");
      expect(host.textContent).toMatch(/Site \w+/);
      await act(async () => host.querySelector("button")!.click());
      expect(copy).toHaveBeenLastCalledWith(value, undefined);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
      vi.unstubAllGlobals();
    }
  },
);
