// @vitest-environment jsdom
import { EnvironmentId, type SourceControlProviderAuth } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Option from "effect/Option";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { receiveWindowMessage } from "../../chatWindow/windowMessages";
import { GitHubAccountSettings } from "./GitHubAccountSettings";
import { GitHubTokenSettings } from "./GitHubTokenSettings";
import { RedactedSensitiveText } from "./RedactedSensitiveText";

const save = vi.hoisted(() => vi.fn());
vi.mock("../../hooks/useSettings", async (original) => ({
  ...(await original<typeof import("../../hooks/useSettings")>()),
  useEnvironmentSettings: () => ({
    hosts: {},
    tokens: { "zuqforge.invalid": "saved", "github.com": "saved" },
  }),
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => save }));

it("hides even revealed logins, emails and saved hosts but uses the actual host for an edit", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  const container = document.createElement("div");
  const root = createRoot(container);
  const auth: SourceControlProviderAuth = {
    status: "authenticated",
    host: Option.none(),
    account: Option.none(),
    detail: Option.none(),
    accounts: [
      { host: "zuqforge.invalid", account: "zuqperson", active: true, authenticated: true },
      {
        host: "zuqforge.invalid",
        account: "zuqold",
        active: false,
        authenticated: false,
        error: "Invalid zuqold",
      },
      { host: "github.com", account: "zuqother", active: true, authenticated: true },
    ],
  };
  const environmentId = EnvironmentId.make("test");
  const click = (label: string) =>
    act(async () => container.querySelector<HTMLElement>('[aria-label="' + label + '"]')!.click());
  try {
    await act(async () =>
      root.render(
        <>
          <GitHubAccountSettings auth={auth} environmentId={environmentId} onSaved={vi.fn()} />
          <GitHubTokenSettings environmentId={environmentId} onSaved={vi.fn()} />
          <RedactedSensitiveText
            value="zuqemail@example.invalid"
            ariaLabel="Reveal email"
            revealTooltip="Show"
            hideTooltip="Hide"
          />
        </>,
      ),
    );
    await click("Reveal GitHub accounts");
    await click("Reveal email");
    expect(container.textContent).toContain("zuqperson");
    expect(container.textContent).toContain("zuqemail");
    expect(container.textContent).toContain("Saved for zuqforge.invalid, github.com.");
    await act(async () =>
      receiveWindowMessage({ type: "settings", patch: { screenRecordingPrivacy: true } }),
    );
    expect(container.innerHTML).not.toMatch(/zuq/i);
    expect(container.textContent).toContain("github.com");
    save.mockResolvedValue({ _tag: "Success" });
    await act(async () =>
      container.querySelector<HTMLElement>('[aria-label^="Use GitHub on Site "]')!.click(),
    );
    expect(save.mock.lastCall?.[0].input.patch.sourceControlHosts.github.hosts).toEqual({
      "zuqforge.invalid": { enabled: false },
    });
  } finally {
    act(() => root.unmount());
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    vi.unstubAllGlobals();
  }
});
